"""Tests for agent/collect_status.py: the payload must not state things the record does not.

Run with: python3 -m unittest discover -s test -p 'test_*.py'
"""

import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "agent"))

import collect_status as cs  # noqa: E402


class StateTests(unittest.TestCase):
    """A stream is waiting only when its report says so, not when a word appears in it."""

    def test_prose_mention_of_stopped_is_not_waiting(self):
        self.assertEqual(
            cs.state_for("Freeze respected: nothing was stopped, both pipelines are working.", 2),
            ("working", "working now"),
        )

    def test_prose_mention_of_blocked_is_not_waiting(self):
        state, _ = cs.state_for("Unblocked the deploy; blocked tickets are all closed now.", 5)
        self.assertEqual(state, "working")

    def test_a_real_state_claim_is_waiting(self):
        self.assertEqual(
            cs.state_for("Waiting on his decision about the deploy window.", 2),
            ("waiting", "waiting for a decision"),
        )

    def test_blocked_by_is_waiting(self):
        self.assertEqual(cs.state_for("Blocked by the missing API key.", 3)[0], "waiting")

    def test_no_report_and_old_activity_is_quiet(self):
        self.assertEqual(cs.state_for("", 90)[0], "quiet")

    def test_only_the_first_line_is_read(self):
        report = "Deploy is green.\nBlocked tickets are all closed, nothing waiting on him."
        self.assertEqual(cs.state_for(report, 2)[0], "working")


class UsageTests(unittest.TestCase):
    """The Usage card needs a usage block, built from the same task rows the streams use."""

    RULES = [(("autonomous build",), "sprout-build", "Sprout build")]

    def test_usage_comes_from_task_cost(self):
        tasks = [{"name": "sprout autonomous build", "cost_today_pct": 0.08}]
        usage = cs.usage_from_tasks(tasks, self.RULES)
        self.assertIsNotNone(usage)
        self.assertEqual(usage["percent_used_today"], 8)
        self.assertEqual(usage["percent_remaining"], 92)
        self.assertEqual(usage["streams"], [{"name": "Sprout build", "percent_used": 8.0}])
        self.assertIn("read_at", usage)
        self.assertIn("window_ends_at", usage)

    def test_platform_spend_counts_in_the_total(self):
        tasks = [
            {"name": "sprout autonomous build", "cost_today_pct": 0.08},
            {"name": "platform thing", "cost_today_pct": 0.5},
        ]
        usage = cs.usage_from_tasks(tasks, self.RULES)
        self.assertEqual(usage["percent_used_today"], 58)
        self.assertEqual(usage["percent_remaining"], 42)
        self.assertEqual([row["percent_used"] for row in usage["streams"]], [50.0, 8.0])

    def test_no_cost_means_no_usage_block(self):
        self.assertIsNone(cs.usage_from_tasks([{"name": "x", "cost_today_pct": 0}], self.RULES))

    def test_usage_is_capped_at_100(self):
        tasks = [{"name": "a", "cost_today_pct": 0.9}, {"name": "b", "cost_today_pct": 0.9}]
        usage = cs.usage_from_tasks(tasks, self.RULES)
        self.assertEqual(usage["percent_used_today"], 100)
        self.assertEqual(usage["percent_remaining"], 0)


class SummaryTests(unittest.TestCase):
    """A stream with no report is a real row: it gets a sentence, never a blank cell."""

    def test_no_report_says_so(self):
        self.assertEqual(cs.stream_summary("", 8), "active, no report in the last 8h")

    def test_a_report_is_its_first_line(self):
        self.assertEqual(cs.stream_summary("Deploy is green.\nSecond line."), "Deploy is green.")

    def test_a_report_is_clipped(self):
        self.assertLessEqual(len(cs.stream_summary("x" * 400)), cs.SUMMARY_CHARS)


if __name__ == "__main__":
    unittest.main()
