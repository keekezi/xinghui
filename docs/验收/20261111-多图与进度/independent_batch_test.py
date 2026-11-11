import base64, io
from unittest.mock import patch
from django.test import TransactionTestCase, override_settings
from django.core.files.uploadedfile import SimpleUploadedFile
from PIL import Image
from studio.tests_api import ApiContractTests
from studio.tests_provider import FakeSession, FakeResponse, png_bytes
from studio.views_assets import save_upload
from studio.models import Job, Reservation, CreditLedger
from studio import worker

@override_settings(IMAGE_API_KEY='test-only', IMAGE_API_BASE_URL='https://example.invalid/v1', PASSWORD_HASHERS=['django.contrib.auth.hashers.MD5PasswordHasher'])
class IndependentBatch(TransactionTestCase):
    setUp=ApiContractTests.setUp
    tearDown=ApiContractTests.tearDown
    post=ApiContractTests.post
    payload=ApiContractTests.payload
    def create_batch(self):
        buf=io.BytesIO(); Image.new('RGB',(128,192),(20,90,200)).save(buf,'JPEG')
        second=save_upload(SimpleUploadedFile('different.jpg',buf.getvalue(),content_type='image/jpeg'),self.project,self.a)
        with Image.open(self.asset.original.path) as a, Image.open(second.original.path) as b:
            self.assertNotEqual(a.getpixel((10,10)),b.getpixel((10,10)))
        p=self.payload(asset_ids=[str(self.asset.pk),str(second.pk)],batch_mode='direct',max_credits=10)
        q=self.post('/api/jobs/quote',p); self.assertEqual(q.status_code,200); self.assertEqual((q.json()['count'],q.json()['total_credits']),(2,10))
        r=self.post('/api/jobs',p); self.assertEqual(r.status_code,200,r.content)
        again=self.post('/api/jobs',p); self.assertEqual(again.json()['batch_id'],r.json()['batch_id'])
        return [j['id'] for j in r.json()['jobs']]
    def response(self,color):
        return FakeResponse({'data':[{'b64_json':base64.b64encode(png_bytes((128,192),color)).decode()}]})
    def run_batch(self, fail):
        ids=self.create_batch()
        sessions=[FakeSession(self.response((180,150,130))), FakeSession(FakeResponse(status=400) if fail else self.response((20,90,200)))]
        with patch('studio.provider.requests.Session',side_effect=sessions):
            self.assertTrue(worker.process_once()); self.assertTrue(worker.process_once()); self.assertFalse(worker.process_once())
        jobs=[Job.objects.get(pk=i) for i in ids]
        self.assertEqual([j.status for j in jobs],['succeeded','failed' if fail else 'succeeded'])
        self.assertEqual(jobs[0].progress,100)
        if not fail:
            self.assertEqual(jobs[1].progress,100)
            with Image.open(jobs[0].output.path) as a, Image.open(jobs[1].output.path) as b: self.assertNotEqual(a.convert('RGB').getpixel((10,10)),b.convert('RGB').getpixel((10,10)))
        self.assertEqual([Reservation.objects.get(job=j).status for j in jobs],['settled','released' if fail else 'settled'])
        w=self.ta.wallet; w.refresh_from_db(); self.assertEqual((w.available,w.reserved,w.consumed),(95 if fail else 90,0,5 if fail else 10))
        before=CreditLedger.objects.count(); worker.recover_stale_jobs(); self.assertEqual(CreditLedger.objects.count(),before)
        print('EVIDENCE',fail,[(j.status,j.progress,Reservation.objects.get(job=j).status) for j in jobs],(w.available,w.reserved,w.consumed),flush=True)
    def test_mixed(self): self.run_batch(True)
    def test_both_success(self): self.run_batch(False)
