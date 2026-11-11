"""YuNet + SFace 的本机 ONNX 对照，仅输出统计量。五点模板遵循 OpenCV Zoo 模型接口。"""
import numpy as np
from PIL import Image

REFERENCE = np.array([[38.2946,51.6963],[73.5318,51.5014],[56.0252,71.7366],
                      [41.5493,92.3655],[70.7299,92.2041]],dtype=np.float64)


def iou(a,b):
    lo=np.maximum(a[:2],b[:2])
    hi=np.minimum(a[:2]+a[2:4],b[:2]+b[2:4])
    intersection=np.prod(np.maximum(0,hi-lo))
    return intersection/max(1,a[2]*a[3]+b[2]*b[3]-intersection)


def detect(image, session):
    width,height=image.size
    rows=[]
    names=[out.name for out in session.get_outputs()]
    for bound in (512,256):
        scale=min(1,bound/max(width,height))
        size=(max(1,round(width*scale)),max(1,round(height*scale)))
        canvas=np.zeros((640,640,3),dtype=np.float32)
        canvas[:size[1],:size[0]]=np.asarray(image.resize(size,Image.Resampling.LANCZOS))[...,::-1]
        data=session.run(None,{session.get_inputs()[0].name:canvas.transpose(2,0,1)[None]})
        output=dict(zip(names,data))
        for stride in (8,16,32):
            cls=output[f"cls_{stride}"].ravel().clip(0,1)
            obj=output[f"obj_{stride}"].ravel().clip(0,1)
            score=np.sqrt(cls*obj)
            boxes=output[f"bbox_{stride}"].reshape(-1,4)
            landmarks=output[f"kps_{stride}"].reshape(-1,5,2)
            for index in np.flatnonzero(score>=.8):
                iy,ix=divmod(int(index),640//stride)
                center=(np.array([ix,iy])+boxes[index,:2])*stride/scale
                wh=np.exp(boxes[index,2:])*stride/scale
                if not (0<=center[0]<width and 0<=center[1]<height): continue
                pts=(np.array([ix,iy])+landmarks[index])*stride/scale
                rows.append(np.r_[center-wh/2,wh,pts.ravel(),score[index]])
    keep=[]
    for row in sorted(rows,key=lambda r:r[-1],reverse=True):
        if not any(iou(row,other)>.3 for other in keep): keep.append(row)
    return keep


def aligned(image,landmarks):
    # Least-squares source-to-template similarity, inverted for Pillow's sampling convention.
    design=[]
    for x,y in landmarks:
        design.extend([[x,-y,1,0],[y,x,0,1]])
    a,b,tx,ty=np.linalg.lstsq(np.asarray(design),REFERENCE.ravel(),rcond=None)[0]
    inverse=np.linalg.inv(np.array([[a,-b,tx],[b,a,ty],[0,0,1]],dtype=np.float64))
    crop=image.transform((112,112),Image.Transform.AFFINE,tuple(inverse[:2].ravel()),Image.Resampling.BILINEAR)
    return np.asarray(crop,dtype=np.float32).transpose(2,0,1)[None]


def compare(before,after,paths,session_factory):
    from face_policy import classify, MIN_CONFIDENCE
    detector=session_factory(paths["detect"],True)
    groups=[detect(im,detector) for im in (before,after)]
    del detector
    def trusted(row):
        points = row[4:14].reshape(5,2)
        return bool(row[-1]>=MIN_CONFIDENCE and min(row[2:4])>=32 and np.linalg.norm(points[0]-points[1])>=8)
    counts=(len(groups[0]),len(groups[1]),sum(trusted(r) for r in groups[0]),sum(trusted(r) for r in groups[1]))
    result={"original_faces":counts[0],"result_faces":counts[1],"trusted_original":counts[2],
            "trusted_result":counts[3],"provider":"ONNXRuntime CPU"}
    result.update(classify(*counts))
    if not groups[0] or len(groups[0])!=len(groups[1]):
        return result
    if not counts[2] or not counts[3]:
        return result
    if len(groups[0])>12:
        result["reason"]="超过单次可比较的 12 人，请人工复核。"
        return result
    recognizer=session_factory(paths["recognize"],True)
    def feature(im,points):
        vector=recognizer.run(None,{recognizer.get_inputs()[0].name:aligned(im,points)})[0].ravel()
        return vector/max(np.linalg.norm(vector),1e-9)
    def centers(rows,im):
        return np.array([(row[:2]+row[2:4]/2)/im.size for row in rows])
    distances=np.linalg.norm(centers(groups[0],before)[:,None]-centers(groups[1],after)[None,:],axis=2)
    scores,offsets,pairs=[],[],[]
    for i,lrow in enumerate(groups[0]):
        j=int(np.argmin(distances[i]))
        if distances[i,j]>.08 or int(np.argmin(distances[:,j]))!=i:
            result["reason"]="位置无法可靠配对，请人工复核。"
            return result
        lp=lrow[4:14].reshape(5,2)
        rp=groups[1][j][4:14].reshape(5,2)
        try:
            score=float(np.dot(feature(before,lp),feature(after,rp)))
        except np.linalg.LinAlgError:
            result["reason"]="五点对齐不稳定，一致性无法判断，请人工复核。"
            return result
        if not np.isfinite(score):
            result["reason"]="未得到有效外观特征，一致性无法判断，请人工复核。"
            return result
        scores.append(round(float(np.clip(score,-1,1)),4))
        offsets.append(round(float(np.linalg.norm(lp/before.size-rp/after.size,axis=1).mean()*100),3))
        pairs.append((scores[-1],offsets[-1],trusted(lrow) and trusted(groups[1][j])))
    result.update(classify(*counts,pairs))
    result.update(cosines=scores,landmark_offset_percent=offsets)
    return result
