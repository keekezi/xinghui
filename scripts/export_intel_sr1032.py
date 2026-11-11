"""转换 Intel OMZ 1032 FP32 的已固定运算图，保持预训练权重，使用原 OpenVINO 验证。"""
import argparse
import hashlib
import json
from pathlib import Path
import sys
import xml.etree.ElementTree as ET
import numpy as np
import onnx
from onnx import helper,numpy_helper,TensorProto
import onnxruntime as ort

PREFIX = "single-image-super-resolution-1032"
SUMS={"xml":"4f355965e070341e1f1df5b954213e0ecca5d43faf8a0c9770efdf04c7442c88fb0aaeb825fc8091b30f0a674c808446",
      "bin":"ec5a759c2d43eebf679040638ad765bc6ce5c16253421ddeb8acafd1ab6c8cb406f9f85b274771d9f670efc3d824e926"}
def convert(root):
    for suffix,checksum in SUMS.items():
        if hashlib.sha384((root/(PREFIX+"."+suffix)).read_bytes()).hexdigest()!=checksum:
            raise ValueError("官方 IR 摘要不匹配")
    ir=ET.parse(root/(PREFIX+".xml")).getroot()
    weights=(root/(PREFIX+".bin")).read_bytes()
    edges={}
    for line in ir.findall("edges/edge"):
        a=line.attrib
        edges.setdefault(a["to-layer"],[]).append((int(a["to-port"]),"v"+a["from-layer"]))
    nodes,initializers,inputs,outputs=[],[],[],[]
    constants={}
    for layer in ir.findall("layers/layer"):
        ident=layer.get("id")
        name="v"+ident
        op=layer.get("type")
        attrs=layer.find("data")
        args=[src for _,src in sorted(edges.get(ident,[]))]
        kw={}
        if op=="Parameter":
            small=layer.get("name")=="0"
            inputs.append(helper.make_tensor_value_info(name,TensorProto.FLOAT,[1,3,"H" if small else "H4","W" if small else "W4"]))
            continue
        if op=="Const":
            dtype={"f32":"<f4","i64":"<i8","u64":"<u8"}[attrs.get("element_type")]
            dims=tuple(int(i) for i in attrs.get("shape").split(",") if i.strip())
            start,length=int(attrs.get("offset")),int(attrs.get("size"))
            data=np.frombuffer(weights[start:start+length],dtype=dtype).reshape(dims)
            if dtype=="<u8": data=data.astype(np.int64)
            constants[name]=data
            initializers.append(numpy_helper.from_array(data,name))
            continue
        if op=="Result":
            outputs.append(helper.make_tensor_value_info(args[0],TensorProto.FLOAT,[1,3,"H4","W4"]))
            continue
        if op=="Convolution":
            op="Conv"
            kw["strides"]=list(map(int,attrs.get("strides").split(",")))
            kw["dilations"]=list(map(int,attrs.get("dilations").split(",")))
            kw["pads"]=list(map(int,(attrs.get("pads_begin")+","+attrs.get("pads_end")).split(",")))
        elif op=="StridedSlice":
            assert attrs.get("begin_mask")=="0" and attrs.get("end_mask")=="0"
            op="Slice"
            args.insert(3,"")  # ONNX requires axes before steps.
        elif op=="Transpose":
            kw["perm"]=constants[args.pop()].tolist()
        elif op=="Concat":
            kw["axis"]=int(attrs.get("axis"))
        elif op in {"ShapeOf","ReLU","Multiply","Divide"}:
            op={"ShapeOf":"Shape","ReLU":"Relu","Multiply":"Mul","Divide":"Div"}[op]
        elif op not in {"Reshape","Squeeze","Unsqueeze","Add","Sigmoid"}:
            raise ValueError(op)
        nodes.append(helper.make_node(op,args,[name],name=name,**kw))
    graph=helper.make_graph(nodes,"Intel OMZ SR1032 dynamic spatial dimensions",inputs,outputs,initializers)
    model=helper.make_model(graph,opset_imports=[helper.make_opsetid("",17)],producer_name="xinghui")
    model.ir_version=8
    onnx.checker.check_model(model)
    path=root/"intel-sr1032.onnx"
    onnx.save(model,str(path))
    return path

def validate(root,path):
    sys.path.insert(0,str(root/"reference-runtime"))
    import openvino as ov
    opts=ort.SessionOptions()
    opts.intra_op_num_threads=1
    session=ort.InferenceSession(str(path),opts,providers=["CPUExecutionProvider"])
    core=ov.Core()
    ref=core.read_model(str(root/(PREFIX+".xml")))
    height,width=64,96
    ref.reshape({"0":[1,3,height,width],"1":[1,3,height*4,width*4]})
    runtime=core.compile_model(ref,"CPU",{"INFERENCE_PRECISION_HINT":"f32","INFERENCE_NUM_THREADS":1})
    rng=np.random.default_rng(41)
    lo=rng.uniform(0,255,(1,3,height,width)).astype(np.float32)
    hi=lo.repeat(4,axis=2).repeat(4,axis=3)
    original=runtime({"0":lo,"1":hi})[runtime.output()]
    transformed=session.run(None,{"v1":lo,"v0":hi})[0]
    error=float(np.max(np.abs(original-transformed)))
    if error>.001 or original.shape!=transformed.shape: raise ValueError(f"原网络对照失败 {error}")
    return {"sha256":hashlib.sha256(path.read_bytes()).hexdigest(),"bytes":path.stat().st_size,
            "shape":list(transformed.shape),"fp32_max_delta":error,"source_sha384":SUMS,"references":"OpenVINO vs ONNXRuntime CPUs"}

if __name__=="__main__":
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--models",required=True,type=Path)
    parser.add_argument("--report",required=True,type=Path)
    args=parser.parse_args()
    root=args.models.resolve()
    report=validate(root,convert(root))
    args.report.write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding="utf-8")
    print(json.dumps(report))
