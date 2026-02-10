import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from app.core.enums import RunTrigger
from app.db.init_db import init_db
from app.services.pipeline import get_pipeline_service


if __name__ == "__main__":
    init_db()
    outcome = get_pipeline_service().run(trigger=RunTrigger.MANUAL)
    print(outcome)
