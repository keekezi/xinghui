"""按 PyPI 逐轮子哈希和 Linux 环境依赖关系构建可复核的离线包。"""
import argparse
from concurrent.futures import ThreadPoolExecutor
import email
import hashlib
import json
from pathlib import Path
import shutil
import tarfile
from urllib.request import build_opener,ProxyHandler
from zipfile import ZipFile

from pip._vendor.packaging.markers import default_environment
from pip._vendor.packaging.requirements import Requirement
from pip._vendor.packaging.utils import canonicalize_name,parse_wheel_filename

ROOT = Path(__file__).resolve().parents[1]
VERSIONS = {"onnxruntime":"1.23.2","numpy":"2.3.5","pillow":"12.3.0","packaging":"25.0",
            "flatbuffers":"25.12.19","protobuf":"6.33.5","sympy":"1.14.0","mpmath":"1.3.0",
            "coloredlogs":"15.0.1","humanfriendly":"10.0"}
MODEL = "07c308cf0fc7e6e8b2065a12ed7fc07e1de8febb7dc7839d7b7f15dd66584df9"
OUT = ROOT/"发布包/20261110-MODNet轻量节点"
LAB = ROOT/"backend/runtime/isolated-model-lab"


def digest(path):
    with path.open("rb") as handle:
        return hashlib.file_digest(handle,"sha256").hexdigest()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--wheelhouse",required=True,type=Path)
    parser.add_argument("--proxy")
    args = parser.parse_args()
    env = {**default_environment(),"python_version":"3.12","python_full_version":"3.12.3",
           "os_name":"posix","sys_platform":"linux","platform_system":"Linux","platform_machine":"x86_64","extra":""}
    files = sorted(args.wheelhouse.glob("*.whl"))
    def wheel(path):
        name,version,_,tags = parse_wheel_filename(path.name)
        if VERSIONS.get(name)!=str(version):
            raise ValueError("unexpected package: "+path.name)
        if not any(t.platform=="any" or ("manylinux" in t.platform and t.platform.endswith("_x86_64")) for t in tags):
            raise ValueError("unexpected OS wheel: "+path.name)
        opener = build_opener(ProxyHandler({"https":args.proxy}) if args.proxy else ProxyHandler())
        with opener.open(f"https://pypi.org/pypi/{name}/{version}/json",timeout=35) as response:
            release = json.load(response)
        pypi = next(row for row in release["urls"] if row["filename"]==path.name)
        value = digest(path)
        if (pypi["digests"]["sha256"]!=value or pypi["yanked"] or not pypi["url"].startswith("https://files.pythonhosted.org/")):
            raise ValueError("package provenance mismatch: "+path.name)
        with ZipFile(path) as archive:
            names = archive.namelist()
            meta = email.message_from_bytes(archive.read(next(n for n in names if n.endswith(".dist-info/METADATA"))))
            deps = [Requirement(r) for r in meta.get_all("Requires-Dist",[])]
            active = [r for r in deps if r.marker is None or r.marker.evaluate(env)]
            for r in active:
                dependency = canonicalize_name(r.name)
                if dependency not in VERSIONS or VERSIONS[dependency] not in r.specifier:
                    raise ValueError(f"{name} requires {r}")
            licenses = [n for n in names if ".dist-info/" in n and any(s in n.lower() for s in ("license","copying","notice"))]
        return {"name":name,"version":str(version),"filename":path.name,"sha256":value,
                "url":pypi["url"],"size":path.stat().st_size,"requires":[str(r) for r in active],
                "wheel_license_files":licenses}
    with ThreadPoolExecutor(max_workers=4) as executor:
        rows = list(executor.map(wheel,files))
    if len(rows)!=len(VERSIONS) or {w["name"] for w in rows}!=set(VERSIONS):
        raise ValueError("incomplete CPU wheel set")
    if digest(LAB/"modnet.onnx")!=MODEL: raise ValueError("invalid matting model")
    shutil.copyfile(LAB/"licenses/MODNet.txt",OUT/"MODNet-LICENSE.txt")
    lock = "".join(w["name"]+"=="+w["version"]+" --hash=sha256:"+w["sha256"]+"\n" for w in rows)
    (OUT/"requirements-cpu.lock").write_text(lock,encoding="utf-8",newline="\n")
    docs = ["MODNet与ONNX发行说明.txt","MODNet-LICENSE.txt","requirements-cpu.lock","stage_modnet.py","部署与回滚.md"]
    registry = {"platform":"Linux x86_64 Python 3.12","model":{"provider":"Xenova/modnet","sha256":MODEL},
                "wheels":rows,"files":{n:digest(OUT/n) for n in docs}}
    registry_file = OUT/"Linux轮子与来源.json"
    registry_file.write_text(json.dumps(registry,ensure_ascii=False,indent=2),encoding="utf-8")
    tarpath = OUT/"modnet-cpu-linux-x86_64-py312.tar.gz"
    with tarfile.open(tarpath,"w:gz",compresslevel=2) as tar:
        for n in docs+[registry_file.name]: tar.add(OUT/n,arcname=n,recursive=False)
        tar.add(LAB/"modnet.onnx",arcname="modnet.onnx",recursive=False)
        for p in files: tar.add(p,arcname="wheels/"+p.name,recursive=False)
    checksum = digest(tarpath)
    (OUT/"SHA256SUMS").write_text(checksum+"  "+tarpath.name+"\n",encoding="ascii",newline="\n")
    print(tarpath.name,tarpath.stat().st_size,checksum)


if __name__=="__main__":
    main()
