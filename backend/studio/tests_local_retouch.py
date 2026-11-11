import base64
import io
import os
import json
import shutil
import tempfile
import threading
import time
from contextlib import contextmanager
import psutil
from unittest import skipUnless
from pathlib import Path
from unittest.mock import patch

from django.conf import settings
from django.contrib.auth import get_user_model
from django.core.files.uploadedfile import SimpleUploadedFile
from django.test import TestCase, override_settings
from django.urls import include, path
from django.utils import timezone
from PIL import Image, ImageChops, ImageStat
from .helpers import ApiError
from .local_retouch import apply_local, parameters
from .face_policy import classify
from .retouch_tools import ENLARGE, MODEL_TOOLS, TOOLS, enlarge, quality_gate
from .models import Attempt, Job, Project, Tenant, TenantMember
from .views_assets import save_upload


urlpatterns = [path("api/", include("studio.retouch_urls"))]


@contextmanager
def measure_web_tree(tool):
    # Include preview encoding, final PNG write, ORM commit, review and actual PNG download.
    root = psutil.Process()
    stop = threading.Event()
    peak = baseline = root.memory_info().rss
    started = time.monotonic()
    def sample():
        nonlocal peak
        while not stop.is_set():
            total = 0
            for p in [root,*root.children(recursive=True)]:
                try:
                    total += p.memory_info().rss
                except psutil.NoSuchProcess:
                    continue
            peak = max(peak,total)
            stop.wait(.05)
    monitor = threading.Thread(target=sample,daemon=True)
    monitor.start()
    try:
        yield
    finally:
        stop.set()
        monitor.join()
        print("model_e2e_resources",tool,{"start_mb":round(baseline/1048576,1),
              "tree_peak_mb":round(peak/1048576,1),"additional_mb":round((peak-baseline)/1048576,1),
              "seconds_preview_save_review_download":round(time.monotonic()-started,3)})


@override_settings(ROOT_URLCONF=__name__, ALLOWED_HOSTS=["testserver"])
class LocalRetouchTests(TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        storage = override_settings(MEDIA_ROOT=Path(directory.name),
                                    PRIVATE_STORAGE_ROOT=Path(directory.name), RUNTIME_DIR=Path(directory.name))
        storage.enable()
        self.addCleanup(storage.disable)
        user = get_user_model().objects.create_user("photographer")
        self.tenant = Tenant.objects.create(name="测试影楼", owner=user)
        self.member = TenantMember.objects.create(tenant=self.tenant, user=user, role="owner")
        project = Project.objects.create(tenant=self.tenant, name="精修验证", created_by=user)
        self.image = Image.new("RGB", (96, 96), (230, 215, 195))
        for x in range(25, 65, 3):
            self.image.putpixel((x, 48), (215, 160, 160))
        upload = io.BytesIO()
        self.image.save(upload, "PNG")
        self.asset = save_upload(SimpleUploadedFile("test.png", upload.getvalue()), project, user)
        self.client.force_login(user)
        self.payload = {"asset_id": str(self.asset.pk), "project_id": str(project.pk),
                        "idempotency_key": "test-local-save", "region": {"x": .25, "y": .25, "width": .5, "height": .5},
                        "shape": "ellipse", "feather": 20, "smooth": 40, "shine": 80, "tone": 25}

    def submit(self, route, **changes):
        return self.client.post("/api/retouch/" + route, {**self.payload, **changes}, content_type="application/json")

    def test_real_preview_and_output(self):
        preview = self.submit("preview")
        self.assertEqual(preview.status_code, 200, preview.content)
        with Image.open(io.BytesIO(base64.b64decode(preview.json()["image"].split(",")[1]))) as jpeg:
            self.assertEqual(jpeg.size, self.image.size)
        self.assertFalse(Job.objects.exists())
        response = self.submit("save")
        self.assertEqual(response.status_code, 200, response.content)
        job = Job.objects.get(pk=response.json()["job"]["id"])
        self.assertEqual((job.status, job.review_status, job.credits), ("succeeded", "pending", 0))
        self.assertFalse(Attempt.objects.exists())
        with Image.open(self.asset.working.path) as base, Image.open(job.output.path) as png:
            self.assertEqual((png.size, png.format), (base.size, "PNG"))
            changes = ImageChops.difference(base, png).getbbox()
            self.assertIsNotNone(changes)
            self.assertTrue(all(n >= 24 for n in changes[:2]) and all(n <= 72 for n in changes[2:]))
            self.assertLess(png.getpixel((48, 45))[0], base.getpixel((48, 45))[0])
        self.assertEqual(self.submit("save").json()["job"]["id"], str(job.pk))
        self.assertEqual(self.submit("save", tone=1).status_code, 409)
        self.assertEqual(self.submit("save", parent_job_id=str(job.pk), idempotency_key="child").status_code, 404)
        job.review_status = "approved"
        job.save(update_fields=["review_status"])
        child = self.submit("save", parent_job_id=str(job.pk), idempotency_key="child")
        self.assertEqual(child.json()["job"]["parent_job_id"], str(job.pk))

    def test_invalid_masks_permissions_and_other_assets(self):
        self.assertEqual(self.submit("preview", smooth=101).status_code, 400)
        self.assertEqual(self.submit("preview", region=None).status_code, 400)
        self.assertEqual(self.submit("preview", project_id="00000000-0000-0000-0000-000000000000").status_code, 404)
        other = Tenant.objects.create(name="其他店", owner=self.member.user)
        Project.objects.filter(pk=self.asset.project_id).update(tenant=other)
        self.assertEqual(self.submit("save").status_code, 404)
        self.member.role = "reviewer"
        self.member.save(update_fields=["role"])
        self.assertEqual(self.submit("save").status_code, 403)

    def test_independent_controls_identity_and_limits(self):
        options = parameters({**self.payload, "smooth": 0, "tone": 0, "shine": 0})
        for control in ("smooth", "tone", "shine"):
            result = self.image.copy()
            apply_local(result, {**options, control: 100})
            self.assertIsNotNone(ImageChops.difference(result, self.image).getbbox(), control)
        result = self.image.copy()
        apply_local(result, options)
        self.assertEqual(result.tobytes(), self.image.tobytes())
        with self.assertRaises(ApiError):
            apply_local(result, {**options, "region": {"x": 0, "y": 0, "width": .001, "height": .2}})

    def test_low_memory_and_storage_refusal_do_not_publish(self):
        with patch("studio.retouch_urls.available_memory", return_value=0):
            self.assertEqual(self.submit("save").status_code, 503)
        with patch("studio.retouch_urls.check_storage", side_effect=ApiError("storage_limit", "空间不足", 409)):
            self.assertEqual(self.submit("save").status_code, 409)
        self.assertFalse(Job.objects.exists())
        self.assertFalse(list(Path(settings.PRIVATE_STORAGE_ROOT).rglob("result.png")))

    def test_manual_modules_change_only_selected_region(self):
        original = Image.new("RGB", (96,96))
        original.putdata([((x*3+y)%256, (x+y*3)%220, (x+y)%170)
                          for y in range(96) for x in range(96)])
        for tool in sorted(TOOLS.keys() - ENLARGE - MODEL_TOOLS - {"skin"}):
            with self.subTest(tool=tool):
                options = parameters({**self.payload, "tool":tool, "amount":90,
                                      "sample":{"x":.35,"y":.35}, "direction":45, "color":"#664488", "tolerance":35})
                output = original.copy()
                apply_local(output, options)
                box = ImageChops.difference(original, output).getbbox()
                self.assertIsNotNone(box)
                self.assertTrue(box[0]>=24 and box[1]>=24 and box[2]<=72 and box[3]<=72)
                zero = original.copy()
                apply_local(zero, {**options,"amount":0})
                self.assertEqual(zero.tobytes(), original.tobytes())

    def test_upscale_consistency_and_limits(self):
        base = self.image
        interpolated = enlarge(base, "lanczos")
        candidate = enlarge(base, "backproject")
        def residual(image):
            return sum(ImageStat.Stat(ImageChops.difference(base, image.resize(base.size, Image.Resampling.BOX))).mean)
        self.assertEqual(candidate.size, (192,192))
        self.assertLess(residual(candidate), residual(interpolated))
        response = self.submit("save", tool="backproject")
        self.assertEqual(response.json()["job"]["output_width"], base.width*2)
        with self.assertRaises(ApiError):
            enlarge(Image.new("L",(2001,2000)), "backproject")

    def test_qc_flags_severe_local_change_and_preserves_base(self):
        base = Image.new("RGB",(32,20),(35,65,120))
        qc = quality_gate(base, Image.new("RGB",base.size,"white"), "skin")
        self.assertTrue(qc["fallback"])
        self.assertEqual(qc["identity"], "manual_review")
        def excessive(image, options):
            image.paste("white", (24,24,72,72))
        with patch("studio.retouch_urls.apply_local", side_effect=excessive):
            result = self.submit("save", tool="skin")
        job = Job.objects.get(pk=result.json()["job"]["id"])
        self.assertTrue(job.recipe_snapshot["technical_quality"]["fallback"])
        with Image.open(job.output.path) as png, Image.open(self.asset.working.path) as original:
            self.assertEqual(png.tobytes(),original.tobytes())

    def test_child_geometry_and_out_of_bounds_sample(self):
        self.assertEqual(self.submit("preview", tool="clone", amount=40, sample={"x":0,"y":0}).status_code,400)
        Project.objects.filter(pk=self.asset.project_id).update(category="newborn")
        self.assertEqual(self.submit("save", tool="warp", amount=20,direction=0).status_code,400)

    def test_protect_brush_and_red_spot(self):
        original = Image.new("RGB",(96,96),(180,145,125))
        original.putpixel((48,48),(220,95,95))
        original.putpixel((40,40),(70,55,45))
        options = parameters({**self.payload, "tool":"red_spot", "amount":100})
        output = original.copy()
        apply_local(output,options)
        self.assertLess(output.getpixel((48,48))[0],original.getpixel((48,48))[0])
        self.assertEqual(output.getpixel((40,40)), original.getpixel((40,40)))
        protected = original.copy()
        apply_local(protected,{**options, "protect":[{"width":5,"points":[[.5,.5]]}]})
        self.assertEqual(protected.getpixel((48,48)),original.getpixel((48,48)))
        self.assertEqual(self.submit("save", protect=[{"width":4,"points":[[-1,0]]}]).status_code,400)

    def test_model_node_unavailable_does_not_publish(self):
        with patch("studio.model_port.interpreter",return_value=None):
            states = self.client.get("/api/retouch/capabilities").json()["models"]
            self.assertFalse(any(s["available"] for s in states.values()))
            denied = self.submit("save",tool="realesrgan")
            self.assertEqual(denied.status_code,503)
            self.assertFalse(Job.objects.exists())
        self.asset.media_expires_at = timezone.now()
        self.asset.save(update_fields=["media_expires_at"])
        self.assertEqual(self.submit("preview").status_code,404)

    def test_face_gate_consistent_mismatch_missing_and_unknown(self):
        self.assertEqual(classify(1,1,1,1,[(.81,.13,True)])["decision"],"consistent")
        self.assertTrue(classify(1,1,1,1,[(.15,.14,True)])["fallback"])
        self.assertTrue(classify(2,1,2,1)["fallback"])
        for result in (classify(0,0,0,0),classify(1,0,0,0),classify(1,1,1,0,[(.18,.2,False)]),
                       classify(1,1,1,1,[(.40,.12,True)]),classify(2,2,2,2)):
            self.assertEqual(result["decision"],"undetermined")
            self.assertFalse(result["fallback"])

    def test_face_decision_controls_saved_candidate_and_review(self):
        for name,decision in [("consistent",classify(1,1,1,1,[(.81,.13,True)])),
                              ("lost",classify(1,0,1,0)),("different",classify(1,1,1,1,[(.10,.2,True)])),
                              ("uncertain",classify(0,0,0,0))]:
            @contextmanager
            def face_result(*args,**kwargs):
                yield None,{**decision,"original_faces":1,"result_faces":0 if name=="lost" else 1}
            with self.subTest(name=name),patch("studio.retouch_urls.run_model",face_result):
                response=self.submit("save",check_faces=True,idempotency_key="face-test-"+name)
                self.assertEqual(response.status_code,200,response.content[:250])
                job=Job.objects.get(pk=response.json()["job"]["id"])
                self.assertEqual(job.review_status,"pending")
                qc=job.recipe_snapshot["technical_quality"]
                self.assertEqual(qc["identity"],decision["decision"])
                if decision["fallback"]:
                    self.assertEqual(Path(job.output.path).read_bytes(),Path(self.asset.working.path).read_bytes())
                    self.assertEqual(Path(job.output.path).suffix,".jpg")
                    self.assertIn("复核",job.review_note)
                else:
                    self.assertEqual(Path(job.output.path).suffix,".png")
                    if name=="uncertain": self.assertIn("无法判断",job.review_note)

    def test_no_face_gate_on_non_portraits(self):
        Project.objects.filter(pk=self.asset.project_id).update(category="product")
        with patch("studio.retouch_urls.run_model",side_effect=AssertionError("non-portrait model call")):
            result=self.submit("save",check_faces=True)
        job=Job.objects.get(pk=result.json()["job"]["id"])
        self.assertEqual(job.recipe_snapshot["technical_quality"]["identity"],"not_applicable")
        self.assertNotIn("faces",job.recipe_snapshot["technical_quality"])

    @skipUnless(os.getenv("STUDIO_TEST_LARGE_MATTE")=="1","需要已核验 MODNet 及生成的合成大图")
    @override_settings(ROOT_URLCONF="config.urls")
    def test_studio_sized_modnet(self):
        from .models import Asset
        root = Path(__file__).resolve().parents[2]
        evidence = root/"docs/验收/20261111-大图原尺寸抠图"
        reports = {}
        self.tenant.storage_limit_mb=2048
        self.tenant.save(update_fields=["storage_limit_mb"])
        for label,shape in [("24MP",(4000,6000)),("60MP",(7680,8192))]:
            with self.subTest(label=label), patch("studio.model_port.weights_root",return_value=root/"backend/runtime/isolated-model-lab"):
                with (evidence/(label+"-合成影楼测试原图.jpg")).open("rb") as photo:
                    response=self.client.post("/api/assets",{"project_id":str(self.asset.project_id),"files":photo})
                self.assertEqual(response.status_code,200,response.content[:500])
                asset=Asset.objects.get(pk=response.json()["assets"][0]["id"])
                self.assertEqual((asset.width,asset.height),shape)
                shutil.copyfile(asset.working.path,evidence/(label+"-工作底图.jpg"))
                web=psutil.Process()
                baseline=web.memory_info().rss
                def remaining():
                    total=web.memory_info().rss
                    for child in web.children(recursive=True):
                        try: total+=child.memory_info().rss
                        except psutil.NoSuchProcess: pass
                    return min(psutil.virtual_memory().available,448*1048576-max(0,total-baseline))
                report={}
                for tool in ["modnet_cutout","modnet_background"]:
                    with measure_web_tree(label+"-"+tool),patch("studio.retouch_urls.available_memory",side_effect=remaining):
                        args={"tool":tool,"asset_id":str(asset.pk),"color":"#d7e8cd","idempotency_key":label+tool}
                        preview=self.submit("preview",**args)
                        self.assertEqual(preview.status_code,200,preview.content[:300])
                        saved=self.submit("save",**args)
                        self.assertEqual(saved.status_code,200,saved.content[:300])
                        job=Job.objects.get(pk=saved.json()["job"]["id"])
                        self.assertEqual((job.output_width,job.output_height),shape)
                        self.assertEqual(self.client.post("/api/jobs/"+str(job.pk)+"/review",{"status":"approved"},content_type="application/json").status_code,200)
                        download=self.client.get("/api/jobs/"+str(job.pk)+"/download")
                        self.assertEqual(download.status_code,200)
                        with (evidence/(label+"-"+tool+".png")).open("wb") as file:
                            for block in download.streaming_content: file.write(block)
                        report[tool]=job.recipe_snapshot["technical_quality"]
                        report[tool]["published_bytes"]=job.output_bytes
                reports[label]=report
        (evidence/"大图模型端口实测.json").write_text(json.dumps(reports,ensure_ascii=False,indent=2),encoding="utf-8")

    @skipUnless(os.getenv("STUDIO_TEST_REAL_MODELS")=="1", "仅在离线模型节点上运行")
    def test_real_face_three_states(self):
        root=Path(__file__).resolve().parents[2]
        fixture=root/"docs/验收/20261110-离线模型对照/合成原片.png"
        sample=save_upload(SimpleUploadedFile("程序人像.png",fixture.read_bytes()),
                           self.asset.project,self.member.user)
        def inject_loss(image,options):
            image.paste((52,58,61),(0,0,image.width,image.height))
        def keep_source(image,options):
            pass
        cases=[("consistent",sample,keep_source),("restore_base",sample,inject_loss),("undetermined",self.asset,keep_source)]
        with patch("studio.model_port.weights_root",return_value=root/"backend/runtime/isolated-model-lab"):
            for decision,asset,edit in cases:
                with self.subTest(decision=decision),patch("studio.retouch_urls.apply_local",side_effect=edit):
                    response=self.submit("save",asset_id=str(asset.pk),tool="dodge",amount=30,
                                         check_faces=True,idempotency_key="observed-"+decision)
                    self.assertEqual(response.status_code,200,response.content[:400])
                    job=Job.objects.get(pk=response.json()["job"]["id"])
                    qc=job.recipe_snapshot["technical_quality"]
                    self.assertEqual(qc["faces"]["decision"],decision,qc["faces"])
                    if decision=="restore_base":
                        self.assertEqual(Path(asset.working.path).read_bytes(),Path(job.output.path).read_bytes())
                    print("real_face_decision",decision,"original",qc["faces"]["original_faces"],
                          "result",qc["faces"]["result_faces"],"fallback",qc["fallback"])

    @skipUnless(os.getenv("STUDIO_TEST_REAL_MODELS")=="1", "仅在离线模型节点上运行")
    @override_settings(ROOT_URLCONF="config.urls")
    def test_real_node_preview_save_review_download(self):
        project_root = Path(__file__).resolve().parents[2]
        lab = project_root/"backend/runtime/isolated-model-lab"
        source = project_root/"docs/验收/20261110-离线模型对照/合成原片.png"
        intel_max = os.getenv("STUDIO_TEST_INTEL_MAX")=="1"
        edge = 1000 if intel_max else (512 if os.getenv("STUDIO_MODEL_PROFILE")=="small-cpu" else 256)
        small = Image.open(source).resize((edge,edge),Image.Resampling.LANCZOS)
        encoded = io.BytesIO()
        small.save(encoded,"PNG")
        uploaded = save_upload(SimpleUploadedFile("合成人像.png",encoded.getvalue()),
                               self.asset.project,self.member.user)
        headroom = os.getenv("STUDIO_TEST_MODEL_HEADROOM_MIB")
        if headroom:
            root = psutil.Process()
            baseline = root.memory_info().rss
            def remaining():
                total = root.memory_info().rss
                for child in root.children(recursive=True):
                    try:
                        total += child.memory_info().rss
                    except psutil.NoSuchProcess:
                        pass
                return min(psutil.virtual_memory().available, int(headroom)*1048576 - max(0,total-baseline))
            self.enterContext(patch("studio.retouch_urls.available_memory",side_effect=remaining))
        with patch("studio.model_port.weights_root",return_value=lab):
            caps = self.client.get("/api/retouch/capabilities").json()["models"]
            self.assertTrue(all(s["available"] for s in caps.values()),caps)
            for tool in (["intel_sr4"] if intel_max else sorted(MODEL_TOOLS)):
                with self.subTest(tool=tool), measure_web_tree(tool):
                    kwargs = dict(tool=tool,asset_id=str(uploaded.pk),color="#88bb77",
                                  idempotency_key="smoke-"+tool,check_faces=(tool=="modnet_background" or intel_max))
                    preview = self.submit("preview",**kwargs)
                    self.assertEqual(preview.status_code,200,preview.content[:300])
                    self.assertTrue(preview.json()["image"].startswith("data:image/jpeg;base64,"))
                    saved = self.submit("save",**kwargs)
                    self.assertEqual(saved.status_code,200,saved.content[:300])
                    job = Job.objects.get(pk=saved.json()["job"]["id"])
                    quality = job.recipe_snapshot["technical_quality"]
                    print("real_model_port",tool,quality)
                    self.assertEqual(quality["tool"],tool)
                    if kwargs["check_faces"]:
                        self.assertIn(quality["faces"]["decision"],{"consistent","undetermined"})
                    self.assertEqual(job.review_status,"pending")
                    review = self.client.post("/api/jobs/"+str(job.pk)+"/review",
                                              {"status":"approved","note":"合成素材"},content_type="application/json")
                    self.assertEqual(review.status_code,200,review.content[:300])
                    result = self.client.get("/api/jobs/"+str(job.pk)+"/download")
                    self.assertEqual(result.status_code,200)
                    with Image.open(io.BytesIO(b"".join(result.streaming_content))) as png:
                        self.assertEqual(png.format,"PNG")
                        self.assertEqual(png.size,(4*edge,4*edge) if tool in {"realesrgan","intel_sr4"} else (edge,edge))
                        if tool=="modnet_cutout":
                            self.assertEqual(png.mode,"RGBA")
                            self.assertEqual(png.getchannel("A").getextrema(),(0,255))
