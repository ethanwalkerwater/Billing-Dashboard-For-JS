import base64
import csv
import json
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from course_billing_report import (
    aggregate_records,
    build_report_data,
    normalize_row,
    split_amount,
    split_teachers,
    teacher_name_hash,
    teacher_share,
    parse_cancellation_rate,
    render_html,
    write_report,
)

# 和 packages/billing-core/tests/multi-teacher.test.mjs 共用同一份夹具和期望值，两边结果必须一致
FIXTURES = Path(__file__).resolve().parents[4] / "packages/billing-core/tests/fixtures"


def cents(value):
    return round(value * 100)


def make_row(**overrides):
    row = {
        "学员课程ID": "id-1",
        "课程类型": "Alevel数学",
        "老师": "张老师",
        "学生": "学生A-101",
        "上课时间": "2026/03/01 10:00",
        "下课时间": "2026/03/01 12:00",
        "课程单价": "1000",
        "课程时长": "2",
        "课程总价格": "2000",
        "临时取消": "",
        "授课类型": "1v1",
        "上课地点": "文定",
        "日程 ID": "event-1",
    }
    row.update(overrides)
    return row


class CourseBillingReportTest(unittest.TestCase):
    def test_evening_csv_includes_daily_pay_and_preserves_last_report_on_error(self):
        header = "学生,老师,课程类型,上课时间,下课时间,课程单价,课程时长,课程总价格,临时取消,授课类型\n"
        with TemporaryDirectory() as directory:
            source = Path(directory) / "课表.csv"
            output = Path(directory) / "账单.html"
            source.write_text(
                header +
                "学甲,师甲、师乙、师丙,晚托班,2026/03/01 17:00,2026/03/01 20:00,,,,,晚托班\n"
                "学乙,师甲,晚托班,2026/03/01 17:00,2026/03/01 20:00,,,,,晚托班\n"
                ",师乙,晚托班,2026/03/01 18:00,2026/03/01 19:30,,,,,晚托班\n"
                ",师丙,晚托班,2026/03/01 18:00,2026/03/01 19:00,,,,提前取消-0%,晚托班\n"
                "学甲,师甲、师乙,数学,2026/03/02 10:00,2026/03/02 11:00,500,1,500,,1v1\n",
                encoding="utf-8-sig",
            )
            views = write_report(source, output)["views"]
            student = views["student"]["2026-03"]["学甲"]
            self.assertEqual(student["totals"]["amount"], 16300)
            self.assertEqual(student["totals"]["duration"], 4)
            teachers = views["teacher"]["2026-03"]
            self.assertEqual(teachers["师甲"]["totals"]["amount"], 1050)
            self.assertEqual(teachers["师乙"]["totals"]["amount"], 1450)
            self.assertNotIn("师丙", teachers)
            html = output.read_text(encoding="utf-8")
            self.assertIn("晚托出席天数", html)
            self.assertIn("包月 · 1天", html)
            self.assertIn("师生同填行显示学生时段", html)
            source.write_text(header + "学甲,,晚托班,2026/03/01 17:00,2026/03/01 16:00,,,,,晚托班\n", encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "晚托班.*2"):
                write_report(source, output)
            source.write_text(header + "学甲,师甲,数学,2026/03/01 17:00,2026/03/01 20:00,,,,,晚托班\n", encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "课程类型"):
                write_report(source, output)
            self.assertEqual(output.read_text(encoding="utf-8"), html)

    def test_parse_cancellation_rate_from_label(self):
        self.assertEqual(parse_cancellation_rate("0h-70%"), 0.7)
        self.assertEqual(parse_cancellation_rate("2h-50%"), 0.5)
        self.assertEqual(parse_cancellation_rate("6h-30%"), 0.3)
        self.assertEqual(parse_cancellation_rate("提前取消-0%"), 0)
        self.assertIsNone(parse_cancellation_rate(""))
        self.assertIsNone(parse_cancellation_rate("请假"))

    def test_free_cancellation_is_recognized_without_hiding_inconsistent_source_amounts(self):
        for source_amount in ("0", "", "100"):
            with self.subTest(source_amount=source_amount):
                record = normalize_row(make_row(临时取消="提前取消-0%", 课程总价格=source_amount), 2)
                self.assertTrue(record["isCancelled"])
                self.assertEqual(record["cancellationRate"], 0)
                self.assertEqual(record["expectedAmount"], 0)
                self.assertEqual(record["amount"], 100 if source_amount == "100" else 0)
                codes = {issue["code"] for issue in record["issues"]}
                self.assertNotIn("unknown_cancellation", codes)
                self.assertEqual("amount_mismatch" in codes, source_amount == "100")
                self.assertEqual("missing_amount" in codes, source_amount == "")

    def test_student_view_keeps_teaching_type_and_cancellation_separate(self):
        records = [
            normalize_row(make_row(课程总价格="2000"), 2),
            normalize_row(
                make_row(
                    授课类型="刷题班",
                    课程单价="350",
                    课程时长="1.5",
                    课程总价格="525",
                    上课时间="2026/03/02 10:00",
                    日程_ID="event-2",
                ),
                3,
            ),
            normalize_row(
                make_row(
                    临时取消="0h-70%",
                    课程总价格="1400",
                    上课时间="2026/03/03 10:00",
                    日程_ID="event-3",
                ),
                4,
            ),
        ]

        result = aggregate_records(records, "student", "2026-03", "学生A-101")

        self.assertEqual(result["totals"]["amount"], 3925)
        self.assertEqual(result["totals"]["duration"], 5.5)
        self.assertEqual(result["totals"]["cancelledAmount"], 1400)
        self.assertEqual(result["totals"]["cancelledDuration"], 2)
        self.assertEqual(len(result["groups"]), 3)
        self.assertEqual(
            {(g["courseType"], g["teachingType"], g["cancellationStatus"]) for g in result["groups"]},
            {
                ("Alevel数学", "1v1", "正常上课"),
                ("Alevel数学", "刷题班", "正常上课"),
                ("Alevel数学", "1v1", "0h-70%"),
            },
        )
        cancelled = next(g for g in result["groups"] if g["cancellationStatus"] == "0h-70%")
        self.assertEqual(cancelled["rawRows"], [4])
        tutoring = next(g for g in result["groups"] if g["teachingType"] == "刷题班")
        self.assertEqual(tutoring["unitPriceLabel"], "350")

    def test_teacher_view_groups_by_student(self):
        records = [
            normalize_row(make_row(学生="学生A-101", 课程总价格="2000"), 2),
            normalize_row(make_row(学生="学生B-202", 课程总价格="2000"), 3),
        ]

        result = aggregate_records(records, "teacher", "2026-03", "张老师")

        self.assertEqual(result["totals"]["amount"], 4000)
        self.assertEqual([g["counterparty"] for g in result["groups"]], ["学生A-101", "学生B-202"])

    def test_student_view_orders_normal_lessons_before_cancelled_lessons(self):
        records = [
            normalize_row(make_row(临时取消="0h-70%", 课程总价格="1400"), 2),
            normalize_row(make_row(上课时间="2026/03/02 10:00"), 3),
        ]

        result = aggregate_records(records, "student", "2026-03", "学生A-101")

        self.assertEqual(result["groups"][0]["cancellationStatus"], "正常上课")
        self.assertEqual(result["groups"][1]["cancellationStatus"], "0h-70%")

    def test_quality_issues_expose_source_mismatches_and_missing_dimensions(self):
        mismatch = normalize_row(make_row(课程总价格="1999"), 2)
        missing_student = normalize_row(make_row(学生=" ", 课程总价格="2000"), 3)

        result = aggregate_records([mismatch, missing_student], "teacher", "2026-03", "张老师")

        issue_codes = {issue["code"] for issue in result["qualityIssues"]}
        self.assertIn("amount_mismatch", issue_codes)
        self.assertIn("missing_student", issue_codes)

    def test_rendered_summary_table_has_discount_columns_and_header_units(self):
        records = [normalize_row(make_row(课程总价格="2000"), 2)]
        report_data = build_report_data(records, "unit.csv")

        html = render_html(report_data)

        self.assertIn("总时长（h）", html)
        self.assertIn("课程单价（¥）", html)
        self.assertIn("折扣（%）", html)
        self.assertIn("折扣原因", html)
        self.assertIn("总金额（¥）", html)
        self.assertIn("实际金额（¥）", html)
        self.assertIn('type="number"', html)
        self.assertIn('data-discount-input', html)
        self.assertIn('id="monthSearch"', html)
        self.assertIn('id="entitySearch"', html)
        self.assertIn('data-filter-list="months"', html)
        self.assertIn('data-filter-list="entities"', html)
        self.assertIn('class="filter-grid"', html)
        self.assertIn('class="workspace-layout"', html)
        self.assertIn('class="sidebar-panel"', html)
        self.assertIn('class="content-panel"', html)
        self.assertIn('id="monthChips"', html)
        self.assertIn('id="entityChips"', html)
        self.assertIn('id="sidebarToggle"', html)
        self.assertIn('class="sidebar-body"', html)
        self.assertIn("sidebarCollapsed", html)
        self.assertIn("sidebar-collapsed", html)
        self.assertIn("max-width: 120px", html)
        self.assertIn("min-width: 1120px", html)
        self.assertIn('class="content-actionbar"', html)
        self.assertIn('result-section', html)
        self.assertNotIn('data-section-row', html)
        self.assertIn('subjectLabel}名', html)

    def test_departed_teacher_shows_as_placeholder_and_hash_matches_js(self):
        # 仓库公开，测试里不写原名；哈希必须和 billing-core 的 teacherNameHash 一致
        departed = base64.b64decode("5byg5paH6LGq").decode()
        row = normalize_row(make_row(老师=departed + "老师"), 2)
        self.assertEqual(row["teacher"], "已离职老师")
        self.assertEqual(row["amount"], 2000)
        self.assertEqual(teacher_name_hash("测试"), "f78149cf")


class MultiTeacherTest(unittest.TestCase):
    def test_split_teachers_and_amount(self):
        self.assertEqual(split_teachers(" 蒋思芸，张劭景、李寅鑫 "), ["蒋思芸", "张劭景", "李寅鑫"])
        self.assertEqual(split_teachers("张劭景,,张劭景、"), ["张劭景"])
        self.assertEqual(split_teachers(None), [])
        self.assertEqual(split_amount(1000, 3), [333.34, 333.33, 333.33])
        self.assertEqual(split_amount(0.05, 3), [0.02, 0.02, 0.01])
        for amount, count in ((1000, 3), (333.33, 2), (0.01, 4), (-100, 3), (1234.56, 7)):
            self.assertEqual(sum(cents(share) for share in split_amount(amount, count)), cents(amount))

    def test_single_teacher_unchanged_and_multi_teacher_display(self):
        single = normalize_row(make_row(), 2)
        self.assertEqual(single["teachers"], ["张老师"])
        self.assertEqual(single["teacher"], "张老师")
        self.assertEqual(teacher_share({"teachers": ["张老师"], "amount": 333.333333}, "张老师"), 333.333333)
        pair = normalize_row(make_row(老师="张老师,李老师"), 2)
        self.assertEqual(pair["teachers"], ["张老师", "李老师"])
        self.assertEqual(pair["teacher"], "张老师、李老师")
        empty = normalize_row(make_row(老师=""), 2)
        self.assertEqual(empty["teachers"], [])
        self.assertEqual([issue["code"] for issue in empty["issues"]], ["missing_teacher"])

    def test_student_view_groups_same_teachers_regardless_of_order(self):
        ab = normalize_row(make_row(老师="张老师,李老师", 课程总价格="333.33", 课程单价="166.665"), 2)
        ba = normalize_row(make_row(老师="李老师,张老师", 课程总价格="333.33", 课程单价="166.665", 上课时间="2026/03/02 10:00", 下课时间="2026/03/02 12:00"), 3)
        self.assertEqual(ab["teacher"], ba["teacher"])
        student = aggregate_records([ab, ba], "student", "2026-03", "学生A-101")
        self.assertEqual(len(student["groups"]), 1)
        self.assertEqual(student["groups"][0]["counterparty"], ab["teacher"])
        self.assertEqual(ba["teachers"], ["李老师", "张老师"])
        self.assertEqual(teacher_share(ba, "李老师"), 166.67)
        self.assertEqual(teacher_share(ab, "张老师"), 166.67)

    def test_shared_fixture_matches_js_expected_totals(self):
        expected = json.loads((FIXTURES / "multi-teacher.expected.json").read_text(encoding="utf-8"))
        with (FIXTURES / "multi-teacher.csv").open(encoding="utf-8-sig", newline="") as handle:
            records = [normalize_row(row, index + 2) for index, row in enumerate(csv.DictReader(handle))]
        data = build_report_data(records, "multi-teacher.csv")
        month = expected["month"]
        for view in ("teacher", "student"):
            actual = {
                name: {key: result["totals"][key] for key in ("lessons", "duration", "amount")}
                for name, result in data["views"][view][month].items()
            }
            self.assertEqual(actual, expected[view])
        for record in records:
            if not record["teachers"]:
                continue
            shares = [teacher_share(record, name) for name in dict.fromkeys(record["teachers"])]
            self.assertEqual(sum(cents(share) for share in shares), cents(record["amount"]), record["rawRow"])
        self.assertEqual(data["recordsByRow"]["2"]["teacher"], "张老师、李老师、王老师")
        self.assertEqual(data["recordsByRow"]["2"]["amount"], 1000)
        student_a = data["views"]["student"][month]["学生A-101"]
        self.assertEqual(next(g for g in student_a["groups"] if 2 in g["rawRows"])["counterparty"], "张老师、李老师、王老师")

    def test_departed_teacher_share_counts_toward_split(self):
        departed = base64.b64decode("5byg5paH6LGq").decode()
        records = [normalize_row(make_row(老师=f"{departed},张劭景", 课程总价格="2000"), 2)]
        self.assertEqual(records[0]["teachers"], ["已离职老师", "张劭景"])
        self.assertEqual(aggregate_records(records, "teacher", "2026-03", "张劭景")["totals"]["amount"], 1000)
        self.assertEqual(aggregate_records(records, "teacher", "2026-03", "已离职老师")["totals"]["amount"], 1000)
        self.assertEqual(aggregate_records(records, "student", "2026-03", "学生A-101")["totals"]["amount"], 2000)

    def test_cancelled_lesson_split_after_cancellation_rate(self):
        records = [normalize_row(make_row(老师="张老师、李老师", 临时取消="0h-70%", 课程总价格="1400"), 2)]
        zhang = aggregate_records(records, "teacher", "2026-03", "张老师")["totals"]
        self.assertEqual((zhang["lessons"], zhang["duration"], zhang["amount"], zhang["cancelledAmount"]), (1, 2, 700, 700))


if __name__ == "__main__":
    unittest.main()
