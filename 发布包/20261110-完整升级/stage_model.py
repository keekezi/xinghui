"""Upload a hash-locked MODNet-only CPU package. Prepare without changing current."""
import hashlib
from pathlib import Path
import sys
here=Path(__file__).resolve().parent
root=here.parents[1]
sys.path.insert(0,str(root/"scripts"))
from production_remote import remote, remote_python
package=root/"发布包/20261110-MODNet轻量节点/modnet-cpu-linux-x86_64-py312.tar.gz"
digest="58fab6ebce47f9c16433d4cf9763695442ab41827808a30c9e2e739b6da8d1ac"
assert hashlib.sha256(package.read_bytes()).hexdigest()==digest
name="/srv/xinghui-image/tools/modnet-install-r1.tar.gz"
remote("cat > "+name, package.read_bytes(), timeout=600)
code = """
import hashlib,tarfile,subprocess
from pathlib import Path
archive=Path('/srv/xinghui-image/tools/modnet-install-r1.tar.gz')
folder=archive.with_name('modnet-install-r1')
assert hashlib.sha256(archive.read_bytes()).hexdigest()==expected
folder.mkdir(mode=0o755,exist_ok=True)
with tarfile.open(archive) as z:
    assert all(m.isfile() and (folder/m.name).resolve().is_relative_to(folder) for m in z.getmembers())
    z.extractall(folder,filter='data')
for phase in ('verify','stage'):
    subprocess.run(['/usr/bin/python3','-I','-B','stage_modnet.py',phase],cwd=folder,check=True)
"""
log=remote_python("expected="+repr(digest)+"\n"+code,capture=True,timeout=600)
(here/"MODNet暂存.log").write_text(log,encoding="utf-8")
print(log[-550:])
