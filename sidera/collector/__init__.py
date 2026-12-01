"""GitHub repository collector (stage 1).

Standard library only.  Entry point::

    python -m sidera.collector --sample

See ``README.md`` at the repository root for the full description.
"""

from .collector import Collector, CollectorConfig
from .models import Repo
from .ranges import DateRange, Slice, StarRange
from .search import GitHubSearchClient, SearchError
from .store import Store

__all__ = [
    "Collector",
    "CollectorConfig",
    "DateRange",
    "GitHubSearchClient",
    "Repo",
    "SearchError",
    "Slice",
    "StarRange",
    "Store",
]
