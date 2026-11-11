import json
from decimal import Decimal
from django.contrib.auth import get_user_model
from django.test import TestCase, override_settings
from .models import PhotoCategory, RecipeTemplate, TemplateRevision, Plan, Tenant, Project, CreditLot
from .catalog import CATEGORY_DATA, public_catalog, template_rows, active_category_keys
from .seed import seed_catalog, seed_preview
from .recipes import compile_recipe, normalized_options
from .helpers import ApiError


@override_settings(IMAGE_API_KEY="catalog-test-no-network", PASSWORD_HASHERS=["django.contrib.auth.hashers.MD5PasswordHasher"])
class PhotoCatalogTests(TestCase):
    @classmethod
    def setUpTestData(cls):
        seed_catalog()
        User=get_user_model()
        cls.admin=User.objects.create_user(username="catalog-admin@example.com",password="test",is_staff=True)
        cls.owner=User.objects.create_user(username="catalog-owner@example.com",password="test")
        cls.tenant=Tenant.objects.create(name="目录测试影楼",owner=cls.owner,recharge_rate=Decimal("4"))

    def post(self,url,data):
        return self.client.post(url,json.dumps(data),content_type="application/json")

    def patch(self,url,data):
        return self.client.patch(url,json.dumps(data),content_type="application/json")

    def test_full_catalog_has_six_styles_and_two_distinct_tiers(self):
        self.assertEqual(len(CATEGORY_DATA),30)
        self.assertEqual(PhotoCategory.objects.count(),30)
        self.assertEqual(RecipeTemplate.objects.count(),360)
        self.assertEqual(TemplateRevision.objects.count(),360)
        self.assertEqual(len({c["group"] for c in CATEGORY_DATA}),5)
        for category in CATEGORY_DATA:
            self.assertEqual(len(category["styles"]),6)
            self.assertEqual(len({s["key"] for s in category["styles"]}),6)
            rows=list(RecipeTemplate.objects.filter(category=category["key"]))
            self.assertEqual(len(rows),12)
            self.assertEqual(len({r.prompt for r in rows}),12)
        self.assertEqual(len(list(template_rows())),360)

    def test_seed_preserves_operator_edits_and_ids(self):
        category=PhotoCategory.objects.get(key="maternity")
        category.name="运营调整名称";category.rule="运营保护规则";category.is_active=False;category.save()
        template=RecipeTemplate.objects.get(category="maternity",tier="standard",style_key="cream")
        before_id=template.pk
        template.prompt="运营自定义提示词";template.version=9;template.status="paused";template.save()
        seed_catalog()
        category.refresh_from_db();template.refresh_from_db()
        self.assertEqual(category.name,"运营调整名称")
        self.assertEqual(category.rule,"运营保护规则")
        self.assertFalse(category.is_active)
        self.assertEqual(template.pk,before_id)
        self.assertEqual(template.prompt,"运营自定义提示词")
        self.assertEqual(template.version,9)
        self.assertEqual(template.status,"paused")
        self.assertEqual(RecipeTemplate.objects.count(),360)
        self.assertEqual(TemplateRevision.objects.count(),360)

    def test_seed_migrates_only_exact_legacy_features(self):
        plan=Plan.objects.get(code="studio")
        plan.features=["四类照片与32套配方","私人风格配方","批量处理与审片"]
        plan.price_cents=12345;plan.credits=987;plan.save()
        seed_catalog();plan.refresh_from_db()
        self.assertEqual(plan.price_cents,12345);self.assertEqual(plan.credits,987)
        self.assertEqual(plan.features[0],"全品类照片与多风格配方")
        plan.features=["四类照片与32套配方","运营自定义内容"];plan.save()
        seed_catalog();plan.refresh_from_db()
        self.assertEqual(plan.features,["四类照片与32套配方","运营自定义内容"])

    def test_public_catalog_uses_published_database_styles(self):
        result=public_catalog()
        self.assertEqual(result["summary"],{"categories":30,"styles":180,"templates":360})
        maternity=next(c for c in result["categories"] if c["key"]=="maternity")
        self.assertEqual(maternity["styles"][0]["key"],"cream")
        self.assertNotIn("rule",maternity)
        self.assertNotIn("prompt",maternity["styles"][0])
        RecipeTemplate.objects.filter(category="maternity",style_key="cream").update(status="paused")
        RecipeTemplate.objects.create(category="maternity",tier="standard",style_key="custom",style_name="运营新风格",name="定制",prompt="独立保护规则",status="published")
        maternity=next(c for c in public_catalog()["categories"] if c["key"]=="maternity")
        self.assertNotIn("cream",[s["key"] for s in maternity["styles"]])
        self.assertIn("custom",[s["key"] for s in maternity["styles"]])

    def test_draft_only_category_is_hidden_until_published(self):
        PhotoCategory.objects.create(key="drone",name="航拍",portrait_controls=False,rule="保留地貌")
        self.assertIn("drone",active_category_keys())
        self.assertNotIn("drone",[c["key"] for c in public_catalog()["categories"]])
        t=RecipeTemplate.objects.create(category="drone",tier="standard",style_key="natural",style_name="原色",name="航拍原色",prompt="保留地貌",status="draft")
        self.assertNotIn("drone",[c["key"] for c in public_catalog()["categories"]])
        t.status="published";t.save()
        self.assertIn("drone",[c["key"] for c in public_catalog()["categories"]])

    def test_non_portrait_options_do_not_generate_skin_directives(self):
        opts={"preserve_moles":False,"skin_strength":"medium","reduce_dark_circles":True,"remove_stray_hair":True}
        for category in PhotoCategory.objects.filter(portrait_controls=False):
            t=RecipeTemplate.objects.filter(category=category.key,tier="refined").first()
            snapshot=compile_recipe(t,"",opts,self.tenant)
            self.assertNotIn("毛孔",snapshot["prompt"])
            self.assertNotIn("黑眼圈",snapshot["prompt"])
            self.assertNotIn("碎发",snapshot["prompt"])
            self.assertEqual(snapshot["options"]["skin_strength"],30)
            self.assertFalse(snapshot["options"]["reduce_dark_circles"])
            self.assertFalse(snapshot["options"]["remove_stray_hair"])

    def test_effectively_ignored_options_share_the_same_recipe_hash(self):
        t=RecipeTemplate.objects.get(category="product",tier="standard",style_key="catalog")
        a=compile_recipe(t,"",{},self.tenant)
        b=compile_recipe(t,"",{"preserve_moles":False,"skin_strength":"medium","remove_stray_hair":True},self.tenant)
        self.assertEqual(a["recipe_hash"],b["recipe_hash"])

    def test_children_and_newborn_only_accept_gentle_controls(self):
        for key in ("children","newborn"):
            with self.assertRaises(ApiError) as result:
                normalized_options({"skin_strength":"medium"},key)
            self.assertEqual(result.exception.code,"children_strength")
            opts=normalized_options({"preserve_moles":False,"reduce_dark_circles":True,"remove_stray_hair":True},key)
            self.assertTrue(opts["preserve_moles"])
            self.assertFalse(opts["reduce_dark_circles"])
            self.assertFalse(opts["remove_stray_hair"])

    def test_category_policy_changes_hash_without_rewriting_old_snapshot(self):
        t=RecipeTemplate.objects.get(category="product",tier="standard",style_key="catalog")
        old=compile_recipe(t,"",{},self.tenant)
        before=old["prompt"]
        category=PhotoCategory.objects.get(key="product")
        category.rule+=" 保留序列号周围的划痕。";category.save()
        current=compile_recipe(t,"",{},self.tenant)
        self.assertNotEqual(old["recipe_hash"],current["recipe_hash"])
        self.assertEqual(old["prompt"],before)
        self.assertIn("保留序列号",current["prompt"])
        self.assertEqual(old["model"],current["model"])

    def test_paused_category_blocks_new_quotes_but_preserves_templates(self):
        t=RecipeTemplate.objects.get(category="product",tier="standard",style_key="catalog")
        PhotoCategory.objects.filter(key="product").update(is_active=False)
        with self.assertRaises(ApiError) as result:
            compile_recipe(t,"",{},self.tenant)
        self.assertEqual(result.exception.code,"category_unavailable")
        self.assertNotIn("product",[c["key"] for c in public_catalog()["categories"]])
        t.refresh_from_db()
        self.assertEqual(t.status,"published")
        self.assertEqual(RecipeTemplate.objects.filter(category="product").count(),12)

    def test_category_admin_requires_staff(self):
        self.assertEqual(self.client.get("/api/admin/categories").status_code,401)
        self.client.force_login(self.owner)
        self.assertEqual(self.client.get("/api/admin/categories").status_code,403)
        self.assertEqual(self.post("/api/admin/categories",{"key":"drone","name":"航拍"}).status_code,403)

    def test_admin_creates_and_updates_custom_category_with_audit(self):
        self.client.force_login(self.admin)
        response=self.post("/api/admin/categories",{"key":"drone","name":"航拍摄影","group":"scenes","group_name":"空间与自然","description":"保留地貌细节","portrait_controls":False,"rule":"保留建筑和地貌","sort_order":999})
        self.assertEqual(response.status_code,200,response.content)
        self.assertEqual(response.json()["category"]["template_count"],0)
        response=self.patch("/api/admin/categories/drone",{"name":"航空摄影","is_active":False})
        self.assertEqual(response.status_code,200,response.content)
        self.assertFalse(PhotoCategory.objects.get(key="drone").is_active)
        from .models import AuditEvent
        self.assertEqual(AuditEvent.objects.filter(action="category.create",object_id="drone").count(),1)
        self.assertEqual(AuditEvent.objects.filter(action="category.update",object_id="drone").count(),1)
        listing=self.client.get("/api/admin/categories")
        self.assertEqual(len(listing.json()["categories"]),31)

    def test_admin_rejects_invalid_keys_mass_assignment_and_key_rename(self):
        self.client.force_login(self.admin)
        self.assertEqual(self.post("/api/admin/categories",{"key":"BAD KEY","name":"无效"}).status_code,400)
        self.assertEqual(self.post("/api/admin/categories",{"key":"valid","name":"越权","is_staff":True}).status_code,400)
        self.assertEqual(self.post("/api/admin/categories",{"key":"valid","name":"无效排序","sort_order":100001}).status_code,400)
        self.assertEqual(self.patch("/api/admin/categories/product",{"key":"newkey"}).status_code,400)
        self.assertEqual(self.patch("/api/admin/categories/newborn",{"portrait_controls":False}).status_code,400)
        self.assertEqual(self.post("/api/admin/categories",{"key":"product","name":"重复"}).status_code,409)
        self.assertEqual(PhotoCategory.objects.get(key="product").name,"电商产品")

    @override_settings(PREVIEW_ADMIN_EMAIL="preview-admin@example.com",PREVIEW_ADMIN_PASSWORD="Admin-Catalog-12345",PREVIEW_STUDIO_EMAIL="preview-owner@example.com",PREVIEW_STUDIO_PASSWORD="Owner-Catalog-12345")
    def test_preview_rebrand_reuses_tenant_and_credit_grant(self):
        tenant=seed_preview()
        before_id=tenant.pk
        tenant.name="光叙演示影楼";tenant.save()
        second=seed_preview()
        self.assertEqual(second.pk,before_id)
        self.assertEqual(second.name,"星绘演示影楼")
        self.assertEqual(Tenant.objects.filter(owner=second.owner).count(),1)
        self.assertEqual(CreditLot.objects.filter(tenant=second).count(),1)
        self.assertEqual(second.wallet.available,120)

    def test_project_commercial_fields_default_safely(self):
        project=Project.objects.create(tenant=self.tenant,name="既有项目",category="maternity",created_by=self.owner)
        project.refresh_from_db()
        self.assertEqual(project.status,"active")
        self.assertEqual(project.client_name,"")
        self.assertIsNone(project.delivery_date)
        self.assertIsNone(project.shoot_date)

