from django.core.management.base import BaseCommand
from django.conf import settings
from studio.seed import seed_catalog,seed_preview
class Command(BaseCommand):
    help="初始化分类、套餐及本机预览账号；不覆盖现有密码或数据"
    def add_arguments(self,parser): parser.add_argument("--preview",action="store_true")
    def handle(self,*args,**options):
        seed_catalog()
        if options["preview"]:
            if not settings.LOCAL_PREVIEW: raise RuntimeError("生产配置禁止创建预览账号")
            seed_preview()
        self.stdout.write(self.style.SUCCESS("初始化完成，未覆盖已有账号、提示词或订单。"))
