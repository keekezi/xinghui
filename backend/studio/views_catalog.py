import re
from django.db import transaction
from django.db.models import Count, Q
from .models import PhotoCategory, RecipeTemplate
from .helpers import api, body, text, integer, boolean, ApiError, audit
from .catalog import category_public_data

_FIELDS={"key","name","description","group","group_name","icon","portrait_controls","rule","sort_order","is_active"}

def _key(value, name):
    value=text(value,name,40,True)
    if not re.fullmatch(r"[a-z][a-z0-9_]{1,39}",value):
        raise ApiError("category_key",name+"请使用2至40位小写英文、数字或下划线，并以字母开头")
    return value

def category_admin_data(category, counts=None):
    row=category_public_data(category)
    row["rule"]=category.rule
    row["created_at"]=category.created_at.isoformat()
    row["updated_at"]=category.updated_at.isoformat()
    if counts is None:
        counts=RecipeTemplate.objects.filter(category=category.key).aggregate(
            template_count=Count("id"),published_template_count=Count("id",filter=Q(status="published")))
    row.update(counts)
    return row

def _apply(category, data, creating=False):
    unknown=set(data)-_FIELDS
    if unknown:
        raise ApiError("category_field","包含不允许修改的品类字段")
    if not creating and "key" in data and data["key"]!=category.key:
        raise ApiError("category_key_locked","品类标识用于关联历史项目，创建后不可修改")
    if creating:
        category.key=_key(data.get("key"),"品类标识")
    for field,label,maximum,required in [
        ("name","品类名称",80,True),("description","品类说明",300,False),
        ("group_name","分组名称",80,True),("rule","品类保护规则",6000,False),
        ("icon","图标标识",40,False),
    ]:
        if field in data or (creating and field=="name"):
            setattr(category,field,text(data.get(field),label,maximum,required))
    if "group" in data:
        category.group=_key(data["group"],"分组标识")
    if "sort_order" in data:
        category.sort_order=integer(data["sort_order"],"显示顺序",0,100000)
    for field in ("portrait_controls","is_active"):
        if field in data:
            setattr(category,field,boolean(data[field],field))
    if category.key in ("children","newborn") and not category.portrait_controls:
        raise ApiError("category_protection","儿童照与新生儿照需保留轻度人像保护设置")

@api(["GET","POST"],staff=True)
def categories(request):
    if request.method=="GET":
        counts={r["category"]:{"template_count":r["template_count"],"published_template_count":r["published_template_count"]}
                for r in RecipeTemplate.objects.values("category").annotate(
                    template_count=Count("id"),published_template_count=Count("id",filter=Q(status="published")))}
        return {"categories":[category_admin_data(c,counts.get(c.key,{"template_count":0,"published_template_count":0}))
                              for c in PhotoCategory.objects.order_by("sort_order","name","key")]}
    data=body(request)
    with transaction.atomic():
        category=PhotoCategory()
        _apply(category,data,creating=True)
        category.save(force_insert=True)
        audit(request,"category.create",category,metadata={"category":category_admin_data(category)})
    return {"category":category_admin_data(category)}

@api(["PATCH"],staff=True)
def category_detail(request,key):
    data=body(request)
    with transaction.atomic():
        category=PhotoCategory.objects.select_for_update().get(key=key)
        before=category_admin_data(category)
        _apply(category,data)
        category.save()
        after=category_admin_data(category)
        audit(request,"category.update",category,metadata={"before":before,"after":after})
    return {"category":after}

