"""Tests for star/date range slicing (the 1,000-result cap workaround)."""

from __future__ import annotations

from datetime import date, timedelta

import pytest

from sidera.collector.ranges import (
    DEFAULT_EPOCH,
    RESULT_CAP,
    DateRange,
    Slice,
    StarRange,
)


class TestStarRange:
    def test_qualifier_formats(self) -> None:
        assert StarRange(100, None).qualifier() == "stars:>=100"
        assert StarRange(100, 400).qualifier() == "stars:100..400"
        assert StarRange(100, 100).qualifier() == "stars:100"

    def test_rejects_invalid_bounds(self) -> None:
        with pytest.raises(ValueError):
            StarRange(0, 10)
        with pytest.raises(ValueError):
            StarRange(10, 5)

    def test_open_range_split_is_disjoint_and_covering(self) -> None:
        parent = StarRange(100, None)
        children = parent.split()
        assert children is not None
        low, high = children
        assert low.lo == 100
        assert high.hi is None
        assert high.lo == low.hi + 1
        assert low.qualifier() == "stars:100..400"
        assert high.qualifier() == "stars:>=401"

    @pytest.mark.parametrize(
        "parent",
        [
            StarRange(1, 2),
            StarRange(1, 100),
            StarRange(2, 3),
            StarRange(100, 400),
            StarRange(100, 100_000),
            StarRange(999, 1_000),
            StarRange(500, 501),
        ],
    )
    def test_closed_range_split_is_disjoint_and_covering(self, parent: StarRange) -> None:
        children = parent.split()
        assert children is not None
        low, high = children
        # Disjoint, ordered, inside the parent and covering it exactly.
        assert low.lo == parent.lo
        assert low.hi is not None and low.hi < high.lo
        assert high.hi == parent.hi
        assert low.hi + 1 == high.lo
        # Every integer of the parent falls in exactly one child.
        assert low.hi - low.lo + 1 + (high.hi - high.lo + 1) == parent.hi - parent.lo + 1

    def test_singleton_has_no_split(self) -> None:
        assert StarRange(100, 100).split() is None
        assert StarRange(100, 100).is_singleton is True
        assert StarRange(100, 200).is_singleton is False

    def test_geometric_split_keeps_children_in_the_same_ballpark(self) -> None:
        # Heavy-tailed star counts: geometric midpoint gives similar span ratios.
        low, high = StarRange(1_000, 1_000_000).split()  # type: ignore[misc]
        ratio_low = low.hi / low.lo  # type: ignore[operator]
        ratio_high = high.hi / high.lo  # type: ignore[operator]
        assert 0.5 < ratio_low / ratio_high < 2.0

    def test_repeated_splitting_terminates(self) -> None:
        slice_obj = Slice(StarRange(100, None))
        for _ in range(200):
            children = slice_obj.split(epoch=DEFAULT_EPOCH, today=date(2026, 12, 1))
            if children is None:
                break
            slice_obj = children[0]
        else:  # pragma: no cover
            pytest.fail("splitting did not terminate")
        assert slice_obj.stars.is_singleton
        assert slice_obj.created is not None
        assert slice_obj.created.is_singleton


class TestDateRange:
    def test_qualifier_and_split(self) -> None:
        parent = DateRange(date(2007, 10, 1), date(2010, 1, 31))
        assert parent.qualifier() == "created:2007-10-01..2010-01-31"
        low, high = parent.split()  # type: ignore[misc]
        assert low.lo == parent.lo and high.hi == parent.hi
        assert high.lo == low.hi + timedelta(days=1)
        assert low.hi >= low.lo and high.hi >= high.lo

    def test_singleton_has_no_split(self) -> None:
        day = DateRange(date(2010, 1, 1), date(2010, 1, 1))
        assert day.is_singleton
        assert day.split() is None

    def test_rejects_inverted_range(self) -> None:
        with pytest.raises(ValueError):
            DateRange(date(2010, 1, 2), date(2010, 1, 1))


class TestSliceSplittingPolicy:
    def test_splits_stars_before_dates(self) -> None:
        slice_obj = Slice(StarRange(100, None))
        children = slice_obj.split(epoch=DEFAULT_EPOCH, today=date(2026, 12, 1))
        assert children is not None
        assert all(child.created is None for child in children)
        assert children[0].qualifier() == "stars:100..400"
        assert children[1].qualifier() == "stars:>=401"

    def test_splits_dates_when_stars_are_singletons(self) -> None:
        slice_obj = Slice(StarRange(100, 100))
        children = slice_obj.split(epoch=DEFAULT_EPOCH, today=date(2026, 12, 1))
        assert children is not None
        low, high = children
        assert low.stars == StarRange(100, 100) == high.stars
        assert low.created is not None and high.created is not None
        assert low.created.lo == DEFAULT_EPOCH
        assert high.created.hi == date(2026, 12, 1)
        assert high.created.lo == low.created.hi + timedelta(days=1)

    def test_keeps_inherited_date_range_when_splitting_stars(self) -> None:
        window = DateRange(date(2010, 1, 1), date(2012, 12, 31))
        slice_obj = Slice(StarRange(100, 400), window)
        children = slice_obj.split(epoch=DEFAULT_EPOCH, today=date(2026, 12, 1))
        assert children is not None
        assert all(child.created == window for child in children)

    def test_unsplittable_when_stars_and_date_are_singletons(self) -> None:
        slice_obj = Slice(StarRange(100, 100), DateRange(date(2010, 1, 1), date(2010, 1, 1)))
        assert slice_obj.split(epoch=DEFAULT_EPOCH, today=date(2026, 12, 1)) is None

    def test_gap_shaped_slice_keys_are_distinct(self) -> None:
        keys = {
            Slice(StarRange(100, 400)).key,
            Slice(StarRange(100, 400), DateRange(date(2010, 1, 1), date(2011, 1, 1))).key,
            Slice(StarRange(401, None)).key,
        }
        assert len(keys) == 3

    def test_encode_decode_roundtrip(self) -> None:
        original = Slice(StarRange(100, 400), DateRange(date(2010, 1, 1), date(2011, 1, 1)))
        assert Slice.decode(original.encode()) == original
        open_ended = Slice(StarRange(100, None))
        assert Slice.decode(open_ended.encode()) == open_ended

    def test_priority_prefers_high_stars_then_early_dates(self) -> None:
        high = Slice(StarRange(1_000, None))
        low = Slice(StarRange(100, 400))
        assert high.priority() < low.priority()
        early = Slice(StarRange(100, 100), DateRange(date(2008, 1, 1), date(2009, 1, 1)))
        late = Slice(StarRange(100, 100), DateRange(date(2015, 1, 1), date(2016, 1, 1)))
        assert early.priority() < late.priority()

    def test_result_cap_constant_is_documented_value(self) -> None:
        assert RESULT_CAP == 1_000


class TestSliceCountsSimulation:
    """Simulates splitting a known population: every repo lands in exactly one leaf."""

    def test_all_repositories_are_covered_by_leaves(self) -> None:
        population = list(range(100, 1_100))  # star counts 100..1099, one repo each
        leaves: list[Slice] = []
        queue = [Slice(StarRange(100, None))]
        while queue:
            current = queue.pop()
            if len([s for s in population if self._matches(current, s)]) <= RESULT_CAP:
                leaves.append(current)
                continue
            children = current.split(epoch=DEFAULT_EPOCH, today=date(2026, 12, 1))
            assert children is not None
            queue.extend(children)

        covered: list[int] = []
        for leaf in leaves:
            covered.extend(s for s in population if self._matches(leaf, s))
        assert sorted(covered) == population
        assert len(covered) == len(set(covered))

    @staticmethod
    def _matches(slice_obj: Slice, stars: int) -> bool:
        if slice_obj.stars.hi is None:
            return stars >= slice_obj.stars.lo
        return slice_obj.stars.lo <= stars <= slice_obj.stars.hi
