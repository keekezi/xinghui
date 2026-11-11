import hashlib,json
from .models import ProviderSetting
from .helpers import ApiError,text,boolean,decimal_value
from .catalog import get_category, is_portrait_category

ALLOWED_OPTIONS={"preserve_moles","skin_strength","background_mode","reduce_dark_circles","remove_stray_hair","region"}
LEGACY_SKIN_STRENGTHS={"light":30,"medium":60}
RECIPE_HASH_FIELDS=("template_id","template_version","custom_prompt","options","model","size","quality","category_policy","prompt")

def skin_strength_value(value):
    # Saved recipes and old clients used labels. All new snapshots retain an exact integer.
    if isinstance(value,str) and value in LEGACY_SKIN_STRENGTHS:
        return LEGACY_SKIN_STRENGTHS[value]
    if type(value) is not int or not 0<=value<=100:
        raise ApiError("invalid_strength","皮肤修饰强度必须为0—100的整数")
    return value

def skin_strength_directive(strength,legacy=False):
    light="采用轻度自然修饰，保留毛孔纹理。"
    medium="采用适度修饰，仍保留毛孔纹理，不能改变面部结构。"
    if legacy:
        return light if strength==30 else medium
    if strength==0:
        detail="本次关闭磨皮与肤质整理。基础配方和补充要求中的皮肤瑕疵清除、细纹淡化、纹理平滑要求均不执行，保留原有皮肤纹理和瑕疵；整体曝光与色调仍按配方处理，独立勾选的眼周、发丝选项按其要求处理。"
    elif strength<=30:
        detail=light
    elif strength<=60:
        detail=medium
    else:
        detail="加强临时瑕疵与肤色过渡整理，保留毛孔、自然细纹和面部结构，不做塑料质感磨皮。"
    return f"皮肤修饰强度：{strength}%。"+detail

def recipe_matches_snapshot(previous,current):
    """Accept an exact current hash, or the precisely reconstructed old label representation."""
    if not isinstance(previous,dict):
        return False
    if previous.get("recipe_hash")==current.get("recipe_hash"):
        return bool(current.get("recipe_hash"))
    old_options=previous.get("options")
    if not isinstance(old_options,dict):
        return False
    old_strength=old_options.get("skin_strength")
    if not isinstance(old_strength,str) or old_strength not in LEGACY_SKIN_STRENGTHS:
        return False
    if current["options"]["skin_strength"]!=LEGACY_SKIN_STRENGTHS[old_strength]:
        return False
    legacy_options={**current["options"],"skin_strength":old_strength}
    return (
        old_options==legacy_options
        and bool(current.get("legacy_recipe_hash"))
        and previous.get("recipe_hash")==current["legacy_recipe_hash"]
        and all(key in previous for key in RECIPE_HASH_FIELDS)
        and canonical_hash({key:previous[key] for key in RECIPE_HASH_FIELDS})==previous["recipe_hash"]
    )

def normalized_options(value,category=""):
    if value is None: value={}
    if not isinstance(value,dict) or set(value)-ALLOWED_OPTIONS: raise ApiError("invalid_options","修图选项包含不支持的设置")
    opts={"preserve_moles":True,"skin_strength":30,"background_mode":"preserve_content","reduce_dark_circles":False,"remove_stray_hair":False}
    for k in ("preserve_moles","reduce_dark_circles","remove_stray_hair"):
        if k in value: opts[k]=boolean(value[k],k)
    if "skin_strength" in value:
        opts["skin_strength"]=skin_strength_value(value["skin_strength"])
    if category in ("children","newborn") and opts["skin_strength"]>30:
        raise ApiError("children_strength","儿童照与新生儿照仅开放0—30%的轻度自然修饰")
    if category in ("children","newborn"):
        opts.update(preserve_moles=True,reduce_dark_circles=False,remove_stray_hair=False)
    if "background_mode" in value:
        if value["background_mode"] not in ("preserve_content","locked"): raise ApiError("invalid_background","背景模式无效")
        opts["background_mode"]=value["background_mode"]
    if value.get("region") is not None:
        r=value["region"]
        if not isinstance(r,dict) or set(r)!={"x","y","width","height"}: raise ApiError("invalid_region","局部区域格式无效")
        region={k:round(float(decimal_value(r[k],"区域坐标","0","1",1000)),6) for k in r}
        if region["width"]<0.05 or region["height"]<0.05 or region["x"]+region["width"]>1.000001 or region["y"]+region["height"]>1.000001:
            raise ApiError("invalid_region","修饰区域超出画面或过小")
        opts["region"]=region
    if opts["background_mode"]=="locked" and "region" not in opts:
        raise ApiError("region_required","锁定区域外像素时请先圈定需要修饰的矩形区域")
    if category and not is_portrait_category(category):
        # Old clients may send portrait defaults. They must not turn into skin or face instructions for a product.
        opts.update(preserve_moles=True,skin_strength=30,reduce_dark_circles=False,remove_stray_hair=False)
    return opts

def canonical_hash(value):
    return hashlib.sha256(json.dumps(value,ensure_ascii=False,sort_keys=True,separators=(",",":")).encode()).hexdigest()

def compile_recipe(template,custom_prompt,options,tenant):
    if template.status!="published": raise ApiError("template_unavailable","该配方尚未发布或已暂停")
    category=get_category(template.category)
    if category is None: raise ApiError("category_unavailable","该照片品类已暂停，请选择已开放的品类；历史任务与结果仍可查看")
    custom=text(custom_prompt,"自定义要求",2000)
    opts=normalized_options(options,template.category)
    setting=ProviderSetting.objects.get(pk=1)
    prompt=template.prompt
    directives=[]
    skin_directive_index=None
    if category.rule:
        directives.append("本次品类保护规则："+category.rule)
    if category.portrait_controls and category.key!="restoration":
        directives.append("保留痣、雀斑和胎记。" if opts["preserve_moles"] else "只在用户明确要求时处理可识别皮肤印记，保持身份特征。")
        skin_directive_index=len(directives)
        directives.append(skin_strength_directive(opts["skin_strength"]))
        if opts["reduce_dark_circles"] and category.key not in ("children","newborn"):
            directives.append("轻度淡化黑眼圈，保留眼下自然结构。")
        if opts["remove_stray_hair"] and category.key not in ("children","newborn"):
            directives.append("只整理少量杂乱碎发，保持发际线、发型和头发体积。")
    directives.append("保留背景结构与物体，只允许整体色调协调。" if opts["background_mode"]=="preserve_content" else "仅修改指定区域，区域外保留原始像素。")
    if opts.get("region"):
        directives.append("本次为局部修饰，只处理输入裁切内的目标问题，保持原来的主体结构与边缘，便于合成回原图。")
    if custom:
        directives.append("用户本次补充要求（以主体真实特征、身份、文字与明确保留规则为前提）："+custom)
    prompt+="\n"+"\n".join(directives)
    credits=template.credits_override if template.credits_override is not None else (setting.refined_credits if template.tier=="refined" else setting.standard_credits)
    if not 1<=credits<=100000: raise ApiError("price_invalid","配方价格尚未正确配置")
    cost=tenant.api_cost_override_cents if tenant.api_cost_override_cents is not None else setting.default_api_cost_cents
    policy=canonical_hash({"key":category.key,"rule":category.rule,"portrait_controls":category.portrait_controls})
    snapshot={"template_id":str(template.pk),"template_version":template.version,"category":template.category,"tier":template.tier,"style_key":template.style_key,"style_name":template.style_name,"name":template.name,"custom_prompt":custom,"options":opts,"prompt":prompt,"model":setting.model,"size":setting.image_size,"quality":setting.image_quality,"credits":credits,"estimated_cost_cents":str(cost),"cost_version":setting.cost_version,"category_policy":policy}
    hash_values={k:snapshot[k] for k in RECIPE_HASH_FIELDS}
    snapshot["recipe_hash"]=canonical_hash(hash_values)
    # Only two exact historical representations are eligible. Template, policy, model,
    # custom prompt, other options and full compiled prompt must still hash identically.
    legacy_strength=next((key for key,value in LEGACY_SKIN_STRENGTHS.items() if value==opts["skin_strength"]),None)
    if legacy_strength:
        legacy_directives=list(directives)
        if skin_directive_index is not None:
            legacy_directives[skin_directive_index]=skin_strength_directive(opts["skin_strength"],legacy=True)
        legacy_prompt=template.prompt+"\n"+"\n".join(legacy_directives)
        snapshot["legacy_recipe_hash"]=canonical_hash({**hash_values,"options":{**opts,"skin_strength":legacy_strength},"prompt":legacy_prompt})
    return snapshot
