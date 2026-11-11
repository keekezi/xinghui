from django.apps import AppConfig
from django.db.backends.signals import connection_created
def configure_sqlite(sender, connection, **kwargs):
    if connection.vendor == "sqlite":
        with connection.cursor() as cursor:
            cursor.execute("PRAGMA journal_mode=WAL")
            cursor.execute("PRAGMA busy_timeout=30000")
            cursor.execute("PRAGMA foreign_keys=ON")
class StudioConfig(AppConfig):
    default_auto_field = "django.db.models.BigAutoField"
    name = "studio"
    verbose_name = "影楼云端修图"
    def ready(self):
        connection_created.connect(configure_sqlite,dispatch_uid="studio_sqlite_configuration")
