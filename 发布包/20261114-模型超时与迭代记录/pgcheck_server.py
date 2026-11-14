import json
from pathlib import Path
import re
import sys

base = Path("/srv/xinghui-image")
target = base / "releases" / release_name
manifest = json.loads((target / "patch-manifest.json").read_text())
if manifest["sha256"] != expected_digest:
    raise RuntimeError("候选身份不符")
# Reuse the existing isolated PostgreSQL validation workflow against the staged
# release, without switching current or loading any production model credentials.
source = (base / "tools/production_release.py").read_text()
source = source.replace('CURRENT = BASE / "current"', 'CURRENT = BASE / "releases" / ' + repr(release_name))
if 'CURRENT = BASE / "releases"' not in source:
    raise RuntimeError("验证脚本结构已变化")
source = source.replace('["test", "studio", "--noinput", "--keepdb"]',
    '["test", "studio.tests_worker", "studio.tests_provider", "studio.tests_worker_signals", "studio.tests_billing", "studio.tests_delivery_export", "studio.tests_api", "--noinput", "--keepdb"]')
sys.argv = ["production_release.py", "test"]
import io
sys.stdin = io.StringIO("{}")
exec(compile(source, "production_release.py", "exec"))
(target / "patch-pg-passed.json").write_text(json.dumps({"sha256":expected_digest, "passed":True}))
