import os,sys,json,subprocess,threading,tempfile,io
from pathlib import Path
from wsgiref.simple_server import make_server,WSGIRequestHandler
root=Path(__file__).resolve().parents[3]; sys.path.insert(0,str(root/'backend'))
class Quiet(WSGIRequestHandler):
 def log_message(self,*args): pass
with tempfile.TemporaryDirectory(prefix='qa-',dir=root/'tmp') as tmp:
 os.environ.update(DJANGO_SETTINGS_MODULE='config.settings',PYTHON_DOTENV_DISABLED='1',DATABASE_URL='sqlite:///'+(Path(tmp)/'test.sqlite3').as_posix(),STUDIO_RUNTIME_DIR=tmp,DJANGO_SECRET_KEY='fixture',IMAGE_API_KEY='offline',LOCAL_PREVIEW='1',DJANGO_ALLOWED_HOSTS='127.0.0.1')
 import django; django.setup()
 from django.core.management import call_command
 from django.core.wsgi import get_wsgi_application
 from django.contrib.auth import get_user_model
 from django.test import Client
 from django.db import connections
 from django.core.files.base import ContentFile
 from django.core.files.uploadedfile import SimpleUploadedFile
 from PIL import Image
 from studio.models import Tenant,TenantMember,Project,Job,RecipeTemplate,Reservation,CreditLedger,Wallet,Order,MembershipPeriod,Attempt
 from studio.billing import grant_credits, reserve_job, release_job
 from studio.seed import seed_catalog
 from studio.views_assets import save_upload
 call_command('migrate',verbosity=0); seed_catalog()
 owner=get_user_model().objects.create_user('fixture-owner'); u=get_user_model().objects.create_user('fixture-operator'); u2=get_user_model().objects.create_user('fixture-operator2'); t=Tenant.objects.create(name='测试影楼',owner=owner,seat_limit=5,plan_code='professional')
 for user in (u,u2): TenantMember.objects.create(user=user,tenant=t,role='operator')
 from django.utils import timezone
 from datetime import timedelta
 o=Order.objects.create(tenant=t,user=owner,number='fixture-order',kind='membership',amount_cents=0,credits=0,recharge_rate=1,idempotency_key='fixture-order',status='paid')
 MembershipPeriod.objects.create(tenant=t,order=o,plan_code='professional',starts_at=timezone.now()-timedelta(days=1),ends_at=timezone.now()+timedelta(days=30),credits=0,seats=5,concurrency=4,storage_mb=2048,status='active')
 grant_credits(t,100,'compensation',event_key='fixture-grant'); project=Project.objects.create(tenant=t,created_by=u,name='验收项目',category='portrait')
 template=RecipeTemplate.objects.filter(category='portrait',tier='standard',status='published').first(); print('template',template,flush=True)
 for i in range(3):
  buf=io.BytesIO(); Image.new('RGB',(150,180),('red','blue','green')[i]).save(buf,'PNG'); data=buf.getvalue(); asset=save_upload(SimpleUploadedFile(f'fixture-{i}.png',data,content_type='image/png'),project,u)
  job=Job.objects.create(project=project,tenant=t,created_by=u,asset=asset,template=template,category='portrait',tier='standard',style_key=template.style_key,status='failed' if i==0 else 'succeeded',progress=0 if i==0 else 100,credits=5,idempotency_key=f'fixture-{i}',error_message='模型结果超过核对期限，积分已释放' if i==0 else '')
  if i==0:
   failed=job; job.status='queued'; job.save(); reserve_job(job); release_job(job,reason='fixture expiry'); job.status='failed'; job.error_code='unknown_expired'; job.current_attempt=Attempt.objects.create(job=job,sequence=1,status='unknown',http_status=500,response_received_at=None); job.save()
  else: job.output.save(f'result-{i}.png',ContentFile(data))
 c=Client(); c.force_login(u); c2=Client(); c2.force_login(u2)
 with make_server('127.0.0.1',0,get_wsgi_application(),handler_class=Quiet) as s:
  def serve():
   try:s.serve_forever()
   finally:connections.close_all()
  th=threading.Thread(target=serve); th.start()
  try:
   r=subprocess.run(['node',str(Path(__file__).with_suffix('.cjs'))],cwd=root,input=json.dumps({'port':s.server_port,'session':c.cookies['sessionid'].value,'session2':c2.cookies['sessionid'].value,'project':str(project.pk),'failed':str(failed.pk)}),text=True,timeout=120)
   jobs=list(Job.objects.exclude(idempotency_key__startswith='fixture-').values('status','credits','idempotency_key')); reserves=list(Reservation.objects.all().values('credits','status')); ledger=list(CreditLedger.objects.filter(tenant=t).values('kind','delta_available','delta_reserved','delta_consumed')); wallet=list(Wallet.objects.filter(tenant=t).values('available','reserved','consumed'))
   result={'exit':r.returncode,'retry_jobs':jobs,'reservations':reserves,'ledger':ledger,'wallet':wallet}; Path(__file__).with_name('独立验收-账务对账.json').write_text(json.dumps(result,ensure_ascii=False,indent=2),encoding='utf8'); print(result,flush=True)
  finally:s.shutdown(); th.join(); connections.close_all()
