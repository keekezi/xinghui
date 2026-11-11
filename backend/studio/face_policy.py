"""工程预警阈值；没有登记实名样本，不用于断言身份或估计总体一致率。"""
VERSION = "portrait_signal_v1"
MIN_CONFIDENCE = .90
COSINE_RESTORE = .20
COSINE_CONSISTENT = .55
MAX_STABLE_OFFSET_PERCENT = 2.0


def classify(before_count, after_count, trusted_before, trusted_after, pairs=()):
    result = {"policy":VERSION, "decision":"undetermined","fallback":False,
              "thresholds":{"detector_trusted":MIN_CONFIDENCE,"cosine_restore":COSINE_RESTORE,
                            "cosine_consistent":COSINE_CONSISTENT,"landmark_percent":MAX_STABLE_OFFSET_PERCENT}}
    if before_count == 0 or trusted_before == 0:
        result["reason"]="底图未检出足够可信的人脸，一致性无法判断，请人工查看。"
    elif after_count < trusted_before:
        result.update(decision="restore_base",fallback=True,
                      reason="可信底图人物在修后图中未全部检出，已恢复处理底图，请人工复核。")
    elif before_count != after_count or len(pairs)!=before_count:
        result["reason"]="人数或位置配对不确定，一致性无法判断，请人工逐人复核。"
    elif any(trusted and cosine<COSINE_RESTORE for cosine,offset,trusted in pairs):
        result.update(decision="restore_base",fallback=True,
                      reason="可信人脸配对的外观特征明显不一致，已恢复处理底图，请人工复核。")
    elif (trusted_before==before_count and trusted_after==after_count
          and all(trusted and cosine>=COSINE_CONSISTENT and offset<=MAX_STABLE_OFFSET_PERCENT
                  for cosine,offset,trusted in pairs)):
        result.update(decision="consistent",reason="人数、五点位置与外观信号一致，仍需摄影师审定。")
    else:
        result["reason"]="部分配对置信度、相似度或五点位置不足以确认一致，请人工查看。"
    return result
