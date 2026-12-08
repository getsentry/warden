"""Rank search results for the help-center search box."""

import math
from datetime import datetime, timezone

from ranking.generated_models import RankedResult, SearchHit

# A hit loses half its recency boost every 30 days.
HALF_LIFE_DAYS = 30.0


def score(hit: SearchHit, now: datetime) -> float:
    age_days = (now - hit.updated_at).total_seconds() / 86400
    recency = math.pow(0.5, age_days / HALF_LIFE_DAYS)
    return hit.text_match * 0.8 + recency * 0.2


def rank(hits: list[SearchHit], limit: int = 10) -> list[RankedResult]:
    """Return the `limit` best hits, highest score first."""
    now = datetime.now(timezone.utc)
    ranked = sorted(hits, key=lambda hit: score(hit, now))
    return [RankedResult(article_id=hit.article_id, score=score(hit, now)) for hit in ranked[:limit]]
