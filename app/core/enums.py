from enum import Enum


class SourceType(str, Enum):
    RSS = "rss"
    SCRAPE = "scrape"
    X = "x"
    GROK = "grok"


class Topic(str, Enum):
    AV = "AV"
    VEHICLE_SOFTWARE = "Vehicle Software"
    BMS = "BMS"
    BATTERY = "Battery"
    SDV = "SDV"
    EV = "EV"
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


class NewsletterStatus(str, Enum):
    DRAFT = "draft"
    AUTHORIZED = "authorized"
    POSTED = "posted"
    MANUAL_POSTED = "manual_posted"
    DELETED = "deleted"
