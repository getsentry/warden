from __future__ import annotations

from datetime import datetime
from typing import Optional

from pydantic import BaseModel, ConfigDict, Field


class ArticleRef(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    article_id: str = Field(..., alias="articleId")
    locale: Optional[str] = Field(None, alias="locale")
    title: Optional[str] = Field(None, alias="title")


class RankedResult(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    article_id: str = Field(..., alias="articleId")
    score: float = Field(..., alias="score")


class SearchHit(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    article_id: str = Field(..., alias="articleId")
    text_match: float = Field(..., alias="textMatch")
    updated_at: datetime = Field(..., alias="updatedAt")


class SearchQuery(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    limit: Optional[int] = Field(None, alias="limit")
    locale: Optional[str] = Field(None, alias="locale")
    text: str = Field(..., alias="text")
