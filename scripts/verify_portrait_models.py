"""离线候选验证。只接受已核对的模型，始终生成同一张程序合成图，不读取客户照片。"""
import argparse
import hashlib
import json
import math
import sys
import time
from importlib.metadata import version
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw
import onnxruntime as ort
import torch
import torch.nn.functional as F


WEIGHTS = {
    "modnet.onnx": "07c308cf0fc7e6e8b2065a12ed7fc07e1de8febb7dc7839d7b7f15dd66584df9",
    "realesr-general-x4v3.pth": "8dc7edb9ac80ccdc30c3a5dca6616509367f05fbc184ad95b731f05bece96292",
    "model.onnx": "d5b2a94201849f24ab4c38f2c56d52b1df6a2e6dd178f0f94e25f21997e5a16a",
    "joint_20210926.pth": "c9e1388b19d9334c90db08308c86de208f535920ee381ae8a9cb63484a78351a",
    "pytorch_model.pt": "760d0c0b95c4e0a692165677fe2b82dbdf8fbbd4a3780ca966599c627b082993",
    "face_detection_yunet_2023mar.onnx": "8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4",
    "face_recognition_sface_2021dec.onnx": "0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79",
}
ARCHITECTURE = {
    "unet_deploy.py": "5fa3b9a4ba599908025057d64fe3b44ad71f6bb8614c8d13618a4cd5bbe7936b",
    "weights_init.py": "5feb5da62e7a97cca5e60488c96d76c48074ca7521526dca0a91498880381e5b",
    "detection_model/detection_module.py": "23fce16544465ef41232ce652fecc95a71db3bb81af575d4aefc472a4e45a2ec",
    "detection_model/detection_unet_in.py": "e3b02ff03941aabc967c0fa66c39a00a56e84fbbe98f15c52de6bdf5555a9168",
    "inpainting_model/gconv.py": "fca8ece60d31dabf3d6eda186657efd72328f94aafe7b11fe130259ee873bd20",
    "inpainting_model/inpainting_unet.py": "bc151c88dabac96ef2a17f31c6dc979688d65c4f0f0f8dde73e1c2e845f462dd",
}


def digest(path):
    with path.open("rb") as handle:
        return hashlib.file_digest(handle,"sha256").hexdigest()


def checked(root, name):
    path = root / name
    if digest(path) != WEIGHTS[name]:
        raise ValueError("模型 SHA256 不匹配：" + name)
    return path


def synthetic():
    image = Image.new("RGB",(512,512))
    for y in range(512):
        ImageDraw.Draw(image).line((0,y,512,y),fill=(75+y//7,148+y//10,173+y//12))
    mask = Image.new("L",image.size)
    face = ImageDraw.Draw(image)
    matte = ImageDraw.Draw(mask)
    shapes = [((64,357,447,626),(47,64,85)),((191,296,321,442),(189,142,116)),
              ((123,40,384,352),(64,46,42)),((142,80,370,372),(208,163,134))]
    for box, color in shapes:
        face.ellipse(box,fill=color)
        matte.ellipse(box,fill=255)
    face.pieslice((119,32,384,256),180,348,fill=(63,43,38))
    matte.pieslice((119,32,384,256),180,348,fill=255)
    for x in (195,308):
        face.ellipse((x-21,189,x+20,207),fill=(232,222,210))
        face.ellipse((x-7,190,x+7,204),fill=(59,46,38))
        face.arc((x-23,165,x+21,190),188,342,fill=(96,66,49),width=5)
    face.line((255,203,244,248,261,248),fill=(171,118,96),width=3)
    face.arc((221,251,289,288),12,165,fill=(145,74,75),width=4)
    face.ellipse((185,236,192,243),fill=(194,77,75))
    face.ellipse((288,242,292,246),fill=(103,78,63))
    return image, mask


def tensor(image, device):
    data = np.array(image,dtype=np.float32)/255
    return torch.from_numpy(data).permute(2,0,1).unsqueeze(0).to(device)


def picture(data):
    return Image.fromarray((data[0].permute(1,2,0).clamp(0,1)*255).round().byte().cpu().numpy())


def psnr(image, reference):
    err = np.mean((np.asarray(image,dtype=float)-np.asarray(reference,dtype=float))**2)
    return round(10*math.log10(255**2/max(err,1e-8)),3)


def verify(root, output):
    output.mkdir(exist_ok=True,parents=True)
    image, truth = synthetic()
    image.save(output/"合成原片.png")
    truth.save(output/"合成前景真值.png")
    device = "cuda" if torch.cuda.is_available() else "cpu"
    report = {"fixture":"完全程序合成的单幅图形，不含真实人像", "device":device,
              "hardware":torch.cuda.get_device_name() if device=="cuda" else "CPU",
              "dependencies":{key:version(key) for key in ("torch","spandrel","Pillow","numpy","onnxruntime")},
              "models":{}, "hashes":{}, "human_quality":"未测"}
    def test(name, fn):
        start = time.monotonic()
        try:
            with torch.inference_mode():
                metrics = fn()
            report["models"][name] = {"ran":True,"seconds":round(time.monotonic()-start,2),**metrics}
        except Exception as exc:
            report["models"][name] = {"ran":False,"reason":str(exc)[:450]}
    def matting():
        session = ort.InferenceSession(str(checked(root,"modnet.onnx")),providers=["CPUExecutionProvider"])
        inp = np.transpose(np.asarray(image,dtype=np.float32)/127.5-1,(2,0,1))[None]
        out = session.run(None,{session.get_inputs()[0].name:inp})[0].squeeze()
        matte = Image.fromarray((out.clip(0,1)*255).astype(np.uint8)).resize(image.size)
        matte.save(output/"MODNet蒙版.png")
        Image.composite(image,Image.new("RGB",image.size,"#efe6d7"),matte).save(output/"MODNet换底.png")
        predicted = np.asarray(matte)>127
        expected = np.asarray(truth)>127
        return {"shape":list(out.shape), "foreground_iou":round((expected&predicted).sum()/(expected|predicted).sum(),4),
                "provider":session.get_providers()[0], "weights":"Xenova MODNet, Apache-2.0"}
    def super_resolution():
        from spandrel import ModelLoader
        model = ModelLoader().load_from_state_dict(torch.load(checked(root,"realesr-general-x4v3.pth"), map_location="cpu",weights_only=True))
        small = image.resize((128,128), Image.Resampling.LANCZOS)
        small.save(output/"超分输入128.png")
        inferred = picture(model.to(device).eval()(tensor(small,device)))
        inferred.save(output/"RealESRGAN四倍.png")
        baseline = small.resize(image.size,Image.Resampling.LANCZOS)
        baseline.save(output/"Lanczos四倍.png")
        return {"output":inferred.size, "psnr_vs_synthetic_reference":psnr(inferred,image),
                "lanczos_psnr":psnr(baseline,image),"weights":"xinntao v0.2.5.0 realesr-general-x4v3"}
    def skinmask():
        session = ort.InferenceSession(str(checked(root,"model.onnx")),providers=["CPUExecutionProvider"])
        inp = session.get_inputs()[0]
        output_mask = session.run(None,{inp.name:np.asarray(image,dtype=np.float32)})[0].squeeze()
        if output_mask.max()>1: output_mask = output_mask/255
        Image.fromarray((output_mask.clip(0,1)*255).astype(np.uint8)).save(output/"阿里皮肤蒙版.png")
        return {"shape":list(output_mask.shape), "range":[float(output_mask.min()),float(output_mask.max())],
                "provider":session.get_providers()[0]}
    def load_architecture():
        package = root / "modelscope/models/cv/skin_retouching"
        for filename, expected in ARCHITECTURE.items():
            if digest(package/filename) != expected: raise ValueError("网络结构文件不匹配：" + filename)
        if str(root) not in sys.path:
            sys.path.insert(0,str(root))
    def skin_tone():
        load_architecture()
        from modelscope.models.cv.skin_retouching.unet_deploy import UNet
        network = UNet(3,3,init_weights=False)
        network.load_state_dict(torch.load(checked(root,"pytorch_model.pt"),map_location="cpu",weights_only=True)["generator"])
        x = tensor(image,device)
        response = (network.eval().to(device)(2*x-1)-.5)*.7+.5
        result = picture(x*x*(1-2*response)+2*response*x)
        result.save(output/"阿里匀肤子网.png")
        return {"predicted_map":list(response.shape), "whitening":False, "input":"整张合成脸作为已知ROI"}
    def heal():
        load_architecture()
        from modelscope.models.cv.skin_retouching.detection_model.detection_unet_in import DetectionUNet
        from modelscope.models.cv.skin_retouching.inpainting_model.inpainting_unet import RetouchingNet
        state = torch.load(checked(root,"joint_20210926.pth"),map_location="cpu",weights_only=True)
        det = DetectionUNet(3,1,init_weights=False)
        det.load_state_dict(state["detection_net"])
        repair = RetouchingNet(4,3,init_weights=False)
        repair.load_state_dict(state["inpainting_net"])
        x = 2*tensor(image,device)-1
        pred = det.eval().to(device)(F.interpolate(x,(768,768),mode="bilinear",align_corners=True)).sigmoid()
        pred = F.interpolate(pred,(512,512),mode="nearest")
        holes = torch.where(pred>=.5,1.,torch.where(pred>=.35,pred,0.))
        keep = 1-holes
        repair.to(device)
        repair.eval()
        repaired = repair(x*keep,keep)
        result = picture(((x*keep+repaired*holes)+1)/2)
        result.save(output/"阿里瑕疵修补.png")
        Image.fromarray((holes.cpu().numpy().squeeze()*255).astype(np.uint8)).save(output/"阿里瑕疵蒙版.png")
        target = holes[0,0,236:244,185:193]
        mark = holes[0,0,242:247,288:293]
        return {"detect_max":round(pred.max().item(),4), "changed_mask_pixels":int((holes>0).sum().item()),
                "target_mean_mask":round(target.mean().item(),4),"protected_mole_mean_mask":round(mark.mean().item(),4),
                "input":"整张合成脸作为已知ROI，未验证自动找脸", "whitening":False}
    test("MODNet",matting)
    test("Real-ESRGAN",super_resolution)
    test("阿里皮肤分割",skinmask)
    test("阿里匀肤子网",skin_tone)
    test("阿里自动瑕疵检测与修补子网",heal)
    def face_check():
        import cv2
        def model_buffer(filename):
            return np.frombuffer(checked(root,filename).read_bytes(),dtype=np.uint8)
        empty = np.empty(0,dtype=np.uint8)
        detector = cv2.FaceDetectorYN.create("onnx",model_buffer("face_detection_yunet_2023mar.onnx"),empty,(512,512),.8)
        scorer = cv2.FaceRecognizerSF.create("onnx",model_buffer("face_recognition_sface_2021dec.onnx"),empty)
        before = cv2.cvtColor(np.array(image),cv2.COLOR_RGB2BGR)
        edited = output/"阿里匀肤子网.png"
        with Image.open(edited) as processed:
            after = cv2.cvtColor(np.asarray(processed),cv2.COLOR_RGB2BGR)
        left, right = detector.detect(before)[1], detector.detect(after)[1]
        found = [len(x) if x is not None else 0 for x in (left,right)]
        result = {"detected_counts":found, "detector_threshold":.8,
                  "identity_acceptance_threshold":"待授权样本校准", "embeddings_persisted":False}
        if found == [1,1]:
            lrow, rrow = left[0], right[0]
            result["route"] = "自动定位"
            result["landmark_mean_px"] = float(np.linalg.norm(lrow[4:14].reshape(5,2)-rrow[4:14].reshape(5,2),axis=1).mean())
        else:
            # Synthetic fixture locations are known by construction. Only smoke-test the
            # embedding interface after an explicit abstention by the automatic detection path.
            result["route"] = "自动质检转人工。另用合成时已知五点单独试验特征网络"
            lrow = rrow = np.array([120,55,260,325,195,198,308,198,251,249,223,272,288,272,1],np.float32)
        left_feature = scorer.feature(scorer.alignCrop(before,lrow))
        right_feature = scorer.feature(scorer.alignCrop(after,rrow))
        result["synthetic_cosine"] = round(float(scorer.match(left_feature,right_feature,cv2.FaceRecognizerSF_FR_COSINE)),5)
        return result
    test("YuNet和SFace技术对照",face_check)
    for name, expected in WEIGHTS.items():
        p = root/name
        if p.exists():
            actual = digest(p)
            report["hashes"][name] = {"sha256":actual,"verified":actual==expected}
    (output/"候选验证.json").write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding="utf-8")
    print(json.dumps(report["models"],ensure_ascii=False,indent=2))
    return all(m["ran"] for m in report["models"].values())


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--models",required=True,type=Path)
    parser.add_argument("--output",required=True,type=Path)
    args = parser.parse_args()
    raise SystemExit(0 if verify(args.models.resolve(),args.output.resolve()) else 1)
