import json
import uuid
from copy import deepcopy
from decimal import Decimal
from django.contrib.auth import get_user_model
from django.test import TestCase, override_settings
from .billing import ensure_wallet, grant_credits
from .catalog import get_category
from .helpers import ApiError
from .models import Asset, Job, Project, RecipeTemplate, SavedRecipe, Tenant, TenantMember
from .recipes import canonical_hash, compile_recipe, normalized_options, recipe_matches_snapshot
from .seed import seed_catalog


@override_settings(IMAGE_API_KEY="strength-test-no-network", PASSWORD_HASHERS=["django.contrib.auth.hashers.MD5PasswordHasher"])
class RetouchStrengthTests(TestCase):
    @classmethod
    def setUpTestData(cls):
        seed_catalog()
        cls.user = get_user_model().objects.create_user(username="strength@example.com", password="test")
        cls.tenant = Tenant.objects.create(name="强度验收影楼", owner=cls.user, recharge_rate=Decimal("4"))
        TenantMember.objects.create(tenant=cls.tenant, user=cls.user, role="owner")
        ensure_wallet(cls.tenant)
        grant_credits(cls.tenant, 100, "compensation", event_key="strength-test-initial")
        cls.project = Project.objects.create(tenant=cls.tenant, name="强度测试", category="maternity", created_by=cls.user)
        cls.template = RecipeTemplate.objects.get(category="maternity", tier="standard", style_key="cream")
        cls.asset = Asset.objects.create(
            tenant=cls.tenant, project=cls.project, uploaded_by=cls.user,
            original="test/strength.jpg", filename="strength.jpg", mime_type="image/jpeg",
            width=1024, height=1536, byte_size=100, stored_bytes=100, sha256="a"*64,
        )
        cls.second = Asset.objects.create(
            tenant=cls.tenant, project=cls.project, uploaded_by=cls.user,
            original="test/strength-2.jpg", filename="strength-2.jpg", mime_type="image/jpeg",
            width=1024, height=1536, byte_size=100, stored_bytes=100, sha256="b"*64,
        )

    def setUp(self):
        self.client.force_login(self.user)
        self.client.get("/api/bootstrap")

    def post(self, path, data):
        return self.client.post(path, json.dumps(data), content_type="application/json")

    def payload(self, strength=30, **changes):
        data = {
            "asset_ids": [str(self.asset.pk)], "project_id": str(self.project.pk),
            "template_id": str(self.template.pk), "custom_prompt": "",
            "options": {"skin_strength": strength},
            "max_credits": 20, "idempotency_key": str(uuid.uuid4()),
        }
        data.update(changes)
        return data

    def legacy_snapshot(self, label="light"):
        # This fixture reproduces the actual pre-slider compiled contract, not a new API response.
        strength = 30 if label == "light" else 60
        snap = compile_recipe(self.template, "", {"skin_strength": strength}, self.tenant)
        snap.pop("legacy_recipe_hash", None)
        snap["options"] = {**snap["options"], "skin_strength": label}
        legacy_skin = "采用轻度自然修饰，保留毛孔纹理。" if label == "light" else "采用适度修饰，仍保留毛孔纹理，不能改变面部结构。"
        snap["prompt"] = self.template.prompt + "\n" + "\n".join([
            "本次品类保护规则：" + get_category("maternity").rule,
            "保留痣、雀斑和胎记。", legacy_skin,
            "保留背景结构与物体，只允许整体色调协调。",
        ])
        fields = ("template_id", "template_version", "custom_prompt", "options", "model", "size", "quality", "category_policy", "prompt")
        snap["recipe_hash"] = canonical_hash({key: snap[key] for key in fields})
        return snap

    def approved_legacy_job(self, label="light"):
        snapshot = self.legacy_snapshot(label)
        return Job.objects.create(
            tenant=self.tenant, project=self.project, asset=self.asset, created_by=self.user,
            template=self.template, category="maternity", tier="standard", style_key="cream",
            status="succeeded", review_status="approved", output="test/approved-output.png",
            options=snapshot["options"], prompt=snapshot["prompt"], recipe_snapshot=snapshot,
            credits=5, idempotency_key=str(uuid.uuid4()),
        )

    def test_legacy_labels_normalize_to_exact_numeric_values(self):
        self.assertEqual(normalized_options({"skin_strength": "light"}, "maternity")["skin_strength"], 30)
        self.assertEqual(normalized_options({"skin_strength": "medium"}, "maternity")["skin_strength"], 60)
        a = compile_recipe(self.template, "", {"skin_strength": "light"}, self.tenant)
        b = compile_recipe(self.template, "", {"skin_strength": 30}, self.tenant)
        self.assertEqual(a["recipe_hash"], b["recipe_hash"])
        self.assertEqual(a["prompt"], b["prompt"])

    def test_continuous_integer_strength_has_explicit_prompt_and_distinct_snapshot(self):
        previous_hash = None
        for strength in (0, 1, 29, 30, 31, 45, 60, 61, 100):
            with self.subTest(strength=strength):
                snap = compile_recipe(self.template, "", {"skin_strength": strength}, self.tenant)
                self.assertEqual(snap["options"]["skin_strength"], strength)
                self.assertIn(f"皮肤修饰强度：{strength}%", snap["prompt"])
                self.assertNotEqual(snap["recipe_hash"], previous_hash)
                previous_hash = snap["recipe_hash"]
        self.assertIn("关闭磨皮与肤质整理", compile_recipe(self.template, "", {"skin_strength": 0}, self.tenant)["prompt"])
        zero_prompt=compile_recipe(self.template,"请加强磨皮",{"skin_strength":0},self.tenant)["prompt"]
        self.assertIn("基础配方和补充要求中的皮肤瑕疵清除、细纹淡化、纹理平滑要求均不执行",zero_prompt)
        self.assertIn("独立勾选的眼周、发丝选项按其要求处理",zero_prompt)

    def test_invalid_strength_rejected_before_quoting(self):
        for value in (-1, 101, True, False, 0.5, 30.0, None, [], {}, "30", "strong"):
            with self.subTest(value=value):
                with self.assertRaises(ApiError) as error:
                    normalized_options({"skin_strength": value}, "maternity")
                self.assertEqual(error.exception.code, "invalid_strength")
        response = self.post("/api/jobs/quote", self.payload(101))
        self.assertEqual(response.status_code, 400)
        self.assertEqual(Job.objects.count(), 0)

    def test_children_and_newborn_have_server_enforced_upper_limit(self):
        for category in ("children", "newborn"):
            for value in (0, 1, 20, 30, "light"):
                options = normalized_options({
                    "skin_strength": value, "preserve_moles": False,
                    "reduce_dark_circles": True, "remove_stray_hair": True,
                }, category)
                self.assertLessEqual(options["skin_strength"], 30)
                self.assertTrue(options["preserve_moles"])
                self.assertFalse(options["reduce_dark_circles"])
                self.assertFalse(options["remove_stray_hair"])
            for value in (31, 60, 100, "medium"):
                with self.subTest(category=category, value=value), self.assertRaises(ApiError) as error:
                    normalized_options({"skin_strength": value}, category)
                self.assertEqual(error.exception.code, "children_strength")

    def test_saved_recipe_and_quote_keep_exact_numeric_strength(self):
        response = self.post("/api/recipes", {
            "name": "43%自然精修", "template_id": str(self.template.pk), "options": {"skin_strength": 43},
        })
        self.assertEqual(response.status_code, 200, response.content)
        self.assertEqual(response.json()["recipe"]["options"]["skin_strength"], 43)
        self.assertEqual(SavedRecipe.objects.get().options["skin_strength"], 43)
        self.assertEqual(self.client.get("/api/recipes").json()["recipes"][0]["options"]["skin_strength"], 43)
        quote = self.post("/api/jobs/quote", self.payload(43))
        self.assertEqual(quote.status_code, 200, quote.content)
        self.assertEqual(quote.json()["recipe_summary"]["options"]["skin_strength"], 43)
        self.assertIn("皮肤修饰强度：43%", quote.json()["recipe_summary"]["prompt"])

    def test_submission_freezes_strength_without_network_or_immediate_charge(self):
        response = self.post("/api/jobs", self.payload(47))
        self.assertEqual(response.status_code, 200, response.content)
        job = Job.objects.get()
        self.assertEqual(job.status, "queued")
        self.assertEqual(job.options["skin_strength"], 47)
        self.assertEqual(job.recipe_snapshot["options"]["skin_strength"], 47)
        self.assertIn("皮肤修饰强度：47%", job.prompt)
        wallet = ensure_wallet(self.tenant)
        self.assertEqual(wallet.reserved, 5)
        self.assertEqual(wallet.consumed, 0)

    def test_exact_legacy_light_and_medium_can_match_without_rewriting_history(self):
        for label, value in (("light", 30), ("medium", 60)):
            previous = self.legacy_snapshot(label)
            untouched = deepcopy(previous)
            current = compile_recipe(self.template, "", {"skin_strength": value}, self.tenant)
            self.assertNotEqual(previous["recipe_hash"], current["recipe_hash"])
            self.assertTrue(recipe_matches_snapshot(previous, current))
            self.assertEqual(previous, untouched)

    def test_legacy_batch_quote_reuses_sample_at_same_strength(self):
        sample = self.approved_legacy_job()
        original = deepcopy(sample.recipe_snapshot)
        response = self.post("/api/jobs/quote", self.payload(
            30, asset_ids=[str(self.asset.pk), str(self.second.pk)], sample_job_id=str(sample.pk),
        ))
        self.assertEqual(response.status_code, 200, response.content)
        self.assertEqual(response.json()["reused_count"], 1)
        self.assertEqual(response.json()["count"], 1)
        self.assertEqual(response.json()["total_credits"], 5)
        sample.refresh_from_db()
        self.assertEqual(sample.options["skin_strength"], "light")
        self.assertEqual(sample.recipe_snapshot, original)
        self.assertEqual(ensure_wallet(self.tenant).available, 100)

    def test_changed_strength_or_custom_prompt_cannot_reuse_legacy_sample(self):
        sample = self.approved_legacy_job()
        for changes in ({"strength": 31}, {"strength": 60}, {"custom_prompt": "保留颈部原始印记"}):
            changes = dict(changes)
            strength = changes.pop("strength", 30)
            response = self.post("/api/jobs/quote", self.payload(strength, sample_job_id=str(sample.pk), **changes))
            self.assertEqual(response.status_code, 400, response.content)
            self.assertEqual(response.json()["error"]["code"], "sample_mismatch")
        self.assertEqual(ensure_wallet(self.tenant).available, 100)

    def test_template_or_category_policy_change_cannot_use_legacy_hash(self):
        previous = self.legacy_snapshot()
        self.template.version += 1
        self.template.save(update_fields=["version"])
        self.assertFalse(recipe_matches_snapshot(previous, compile_recipe(self.template, "", {"skin_strength": 30}, self.tenant)))
        self.template.version -= 1
        self.template.save(update_fields=["version"])
        category = get_category("maternity")
        category.rule += " 保留新增的现场信息。"
        category.save(update_fields=["rule"])
        self.assertFalse(recipe_matches_snapshot(previous, compile_recipe(self.template, "", {"skin_strength": 30}, self.tenant)))

    def test_compatibility_does_not_accept_modified_or_numeric_old_snapshot(self):
        previous = self.legacy_snapshot()
        current = compile_recipe(self.template, "", {"skin_strength": 30}, self.tenant)
        forged = deepcopy(previous)
        forged["options"]["skin_strength"] = 30
        self.assertFalse(recipe_matches_snapshot(forged, current))
        forged = deepcopy(previous)
        forged["prompt"] += " 未批准的附加要求。"
        self.assertFalse(recipe_matches_snapshot(forged, current))
        forged = deepcopy(previous)
        forged["options"]["preserve_moles"] = False
        self.assertFalse(recipe_matches_snapshot(forged, current))

    def test_non_portrait_strength_does_not_add_skin_instructions_or_change_hash(self):
        template = RecipeTemplate.objects.get(category="product", tier="standard", style_key="catalog")
        normal = compile_recipe(template, "", {"skin_strength": 30}, self.tenant)
        high = compile_recipe(template, "", {"skin_strength": 100}, self.tenant)
        self.assertEqual(normal["recipe_hash"], high["recipe_hash"])
        self.assertNotIn("皮肤修饰强度", high["prompt"])
        self.assertEqual(high["options"]["skin_strength"], 30)
