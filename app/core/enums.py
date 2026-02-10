from enum import Enum


class SourceType(str, Enum):
    RSS = "rss"
    SCRAPE = "scrape"
    X = "x"


class Topic(str, Enum):
    EV = "EV"
    SDV = "SDV"
    BATTERY = "Battery"
    OTHER = "Other"


class ArticleStatus(str, Enum):
    NEW = "new"
    DUPLICATE = "duplicate"
    IGNORED = "ignored"
    SELECTED = "selected"


class RunStatus(str, Enum):
    RUNNING = "running"
    SUCCESS = "success"
    FAILED = "failed"


class RunTrigger(str, Enum):
    SCHEDULED = "scheduled"
    MANUAL = "manual"
    API = "api"
