"""在本地实验权重目录导出四倍超分的 CPU ONNX，逐像素对照 PyTorch。"""
import argparse
import hashlib
import json
from pathlib import Path

import numpy as np
import onnxruntime as ort
import torch
from spandrel import ModelLoader


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--models", required=True,type=Path)
    args = parser.parse_args()
    source = args.models/"realesr-general-x4v3.pth"
    target = args.models/"realesr-general-x4v3.onnx"
    with source.open("rb") as file:
        if hashlib.file_digest(file,"sha256").hexdigest() != "8dc7edb9ac80ccdc30c3a5dca6616509367f05fbc184ad95b731f05bece96292":
            raise SystemExit("原权重摘要不符")
    model = ModelLoader().load_from_state_dict(torch.load(source,map_location="cpu",weights_only=True)).model.eval()
    torch.set_num_threads(2)
    sample = torch.linspace(0,1,3*64*96).reshape(1,3,64,96)
    torch.onnx.export(model,sample,str(target),dynamo=False,opset_version=17,external_data=False,
                      input_names=["rgb"],output_names=["output"],
                      dynamic_axes={"rgb":{2:"height",3:"width"},"output":{2:"height4",3:"width4"}})
    with torch.inference_mode():
        reference = model(sample).numpy()
    test = ort.InferenceSession(str(target),providers=["CPUExecutionProvider"]).run(None,{"rgb":sample.numpy()})[0]
    delta = float(np.abs(test-reference).max())
    if delta>.002 or reference.shape != test.shape:
        raise SystemExit("ONNX 与原网络输出不符")
    result = {"sha256":hashlib.sha256(target.read_bytes()).hexdigest(),"size":target.stat().st_size,
              "shape":list(test.shape),"max_float_delta":delta,"opset":17}
    print(json.dumps(result))


if __name__=="__main__":
    main()
