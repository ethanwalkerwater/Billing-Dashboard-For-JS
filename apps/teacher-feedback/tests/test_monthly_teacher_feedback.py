import csv
import importlib.util
import sys
import tempfile
import unittest
from pathlib import Path


APP_ROOT = Path(__file__).resolve().parents[1]
SCRIPT_PATH = APP_ROOT / "scripts/monthly_teacher_feedback.py"
SPEC = importlib.util.spec_from_file_location("monthly_teacher_feedback", SCRIPT_PATH)
MODULE = importlib.util.module_from_spec(SPEC)
assert SPEC and SPEC.loader
sys.modules[SPEC.name] = MODULE
SPEC.loader.exec_module(MODULE)

CUMULATIVE_SCRIPT_PATH = APP_ROOT / "scripts/cumulative_teacher_feedback.py"
CUMULATIVE_SPEC = importlib.util.spec_from_file_location(
    "cumulative_teacher_feedback",
    CUMULATIVE_SCRIPT_PATH,
)
CUMULATIVE_MODULE = importlib.util.module_from_spec(CUMULATIVE_SPEC)
assert CUMULATIVE_SPEC and CUMULATIVE_SPEC.loader
sys.modules[CUMULATIVE_SPEC.name] = CUMULATIVE_MODULE
CUMULATIVE_SPEC.loader.exec_module(CUMULATIVE_MODULE)


class MonthlyTeacherFeedbackTests(unittest.TestCase):
    def write_csv(self, path: Path, fieldnames, rows):
        with path.open("w", encoding="utf-8-sig", newline="") as f:
            writer = csv.DictWriter(f, fieldnames=fieldnames)
            writer.writeheader()
            writer.writerows(rows)

    def make_summary_row(self, teacher: str, *, response_count: int = 10):
        row = {
            "teacher": teacher,
            "teacher_total_hours": 10,
            "coverage_rate": 0.8,
            "response_record_count": response_count,
            "matched_response_record_count": max(response_count - 1, 0),
            "merged_response_record_count": max(response_count - 2, 0),
            "matched_merged_response_record_count": max(response_count - 3, 0),
            "responded_student_count": max(response_count - 3, 1),
        }
        for metric in MODULE.METRIC_VIEWS:
            for variant in metric["variants"]:
                prefix = f"metric_{metric['id']}_{variant['id']}"
                row[f"{prefix}_normalized_avg"] = metric["scale_max"]
                row[f"{prefix}_value_count"] = 1
        return row

    def minimal_feedback_fieldnames(self):
        fieldnames = ["提交时间", "老师姓名", "学生姓名", "身份"]
        fieldnames.extend(field["column"] for field in MODULE.NUMERIC_SCORE_FIELDS)
        for field in MODULE.TEXT_FEEDBACK_FIELDS:
            fieldnames.extend(field["columns"])
        return fieldnames

    def test_parse_datetime_supports_common_year_first_and_day_first_formats(self):
        cases = {
            "2026/08/13": "2026-08-13 00:00:00",
            "2026-08-13 09:30": "2026-08-13 09:30:00",
            "2026.08.13 09:30:15": "2026-08-13 09:30:15",
            "13/08/2026": "2026-08-13 00:00:00",
            "13-08-2026 09:30": "2026-08-13 09:30:00",
            "13.08.2026 09:30:15": "2026-08-13 09:30:15",
            "2026-08-13T09:30:15": "2026-08-13 09:30:15",
        }
        for raw, expected in cases.items():
            with self.subTest(raw=raw):
                parsed = MODULE.parse_datetime(raw)
                self.assertIsNotNone(parsed)
                self.assertEqual(expected, parsed.strftime("%Y-%m-%d %H:%M:%S"))

    def test_resolve_feedback_csv_uses_the_only_csv_when_standard_name_is_missing(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            exported = folder / "问卷导出.csv"
            exported.write_text("提交时间\n", encoding="utf-8")

            self.assertEqual(exported.resolve(), MODULE.resolve_feedback_csv(folder / "feedback.csv"))

    def test_resolve_feedback_csv_does_not_guess_when_multiple_csv_files_exist(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            (folder / "a.csv").write_text("a\n", encoding="utf-8")
            (folder / "b.csv").write_text("b\n", encoding="utf-8")
            standard = folder / "feedback.csv"

            self.assertEqual(standard.resolve(), MODULE.resolve_feedback_csv(standard))

    def test_extract_scores_maps_text_choices_to_numbers(self):
        row = {
            "【家长】学习提升效果": "帮助非常大，孩子进步明显",
            "【学生】学习提升效果": "帮助较大，有一定提升",
            "【家长】责任心与服务态度": "偶尔有所欠缺，但总体尚可",
            "【学生】个人魅力": "非常出色，深深吸引我投入学习",
        }
        scores = MODULE.extract_scores(row)
        self.assertEqual(5.0, scores["learning_effect_parent"])
        self.assertEqual(4.0, scores["learning_effect_student"])
        self.assertEqual(3.0, scores["responsibility_parent"])
        self.assertEqual(5.0, scores["charisma_student"])

    def test_extract_scores_keeps_numeric_recommendation(self):
        row = {
            "【学生】推荐值": "10",
            "【家长】推荐值": "8",
            "【学生】责任心与服务态度": "5",
        }
        scores = MODULE.extract_scores(row)
        self.assertEqual(10.0, scores["recommendation_student"])
        self.assertEqual(8.0, scores["recommendation_parent"])
        self.assertEqual(5.0, scores["responsibility_student"])

    def test_extract_scores_supports_legacy_column_aliases(self):
        # 旧版合并列（无【家长/学生】前缀）应回退到学生维度字段。
        row = {"责任心与服务态度": "是的，始终如此，非常满意", "推荐度": "9"}
        scores = MODULE.extract_scores(row)
        self.assertEqual(5.0, scores["responsibility_student"])
        self.assertEqual(9.0, scores["recommendation_student"])

    def test_extract_scores_tolerates_punctuation_and_whitespace_variants(self):
        row = {"【学生】个人魅力": " 一般 课堂氛围较为平淡 "}
        scores = MODULE.extract_scores(row)
        self.assertEqual(3.0, scores["charisma_student"])

    def test_collect_unmapped_score_texts_flags_unknown_text(self):
        raw_records = [
            {"raw_row": {"【学生】个人魅力": "我也说不清楚", "【学生】责任心与服务态度": "5"}},
            {"raw_row": {"【学生】个人魅力": "我也说不清楚"}},
        ]
        unmapped = MODULE.collect_unmapped_score_texts(raw_records)
        self.assertEqual({"【学生】个人魅力": {"我也说不清楚": 2}}, unmapped)

    def test_analyze_org_fields_summarizes_satisfaction_and_strengths(self):
        raw_records = [
            {"raw_row": {"满意度": "非常满意", "机构优势": "师资, 升学结果"}},
            {"raw_row": {"满意度": "满意", "机构优势": "师资"}},
        ]
        analysis = MODULE.analyze_org_fields(raw_records)
        self.assertEqual(2, analysis["satisfaction"]["respondent_count"])
        self.assertEqual(
            {"非常满意": 1, "满意": 1}, analysis["satisfaction"]["distribution"]
        )
        self.assertEqual(2, analysis["org_strengths"]["distribution"]["师资"])
        self.assertEqual(1, analysis["org_strengths"]["distribution"]["升学结果"])

    def test_build_teacher_score_table_outputs_three_metrics(self):
        summary_rows = [self.make_summary_row("包天翊")]
        rows, fieldnames = MODULE.build_teacher_score_table(summary_rows)
        self.assertEqual(
            ["排名", "老师", "学习提升效果", "责任心与服务态度", "个人魅力", "总评分"],
            fieldnames,
        )
        self.assertEqual(1, rows[0]["排名"])
        self.assertEqual("包天翊", rows[0]["老师"])
        # CSV-facing score columns use the same three-decimal precision as the chart.
        self.assertEqual("5.000", rows[0]["学习提升效果"])
        self.assertEqual("5.000", rows[0]["责任心与服务态度"])
        self.assertEqual("5.000", rows[0]["个人魅力"])
        self.assertEqual("5.000", rows[0]["总评分"])

    def test_build_teacher_score_table_rounds_score_columns_to_three_decimals(self):
        summary = self.make_summary_row("老师A")
        summary["metric_learning_effect_total_normalized_avg"] = 4.9966
        summary["metric_responsibility_total_normalized_avg"] = 4.8444
        summary["metric_charisma_total_normalized_avg"] = 4.5

        rows, _ = MODULE.build_teacher_score_table([summary])

        self.assertEqual("4.997", rows[0]["学习提升效果"])
        self.assertEqual("4.844", rows[0]["责任心与服务态度"])
        self.assertEqual("4.500", rows[0]["个人魅力"])

    def test_build_teacher_score_table_marks_zero_count_as_no_score(self):
        summary = self.make_summary_row("无反馈老师")
        for metric_id, _ in MODULE.TEACHER_SCORE_EXPORT_METRICS:
            summary[f"metric_{metric_id}_total_value_count"] = 0
            # 兼容旧汇总产物：即使残留了历史均值，也必须以有效评分数为准。
            summary[f"metric_{metric_id}_total_normalized_avg"] = 4.8

        rows, _ = MODULE.build_teacher_score_table([summary])

        self.assertEqual("", rows[0]["排名"])
        self.assertEqual("无评分", rows[0]["学习提升效果"])
        self.assertEqual("无评分", rows[0]["责任心与服务态度"])
        self.assertEqual("无评分", rows[0]["个人魅力"])
        self.assertEqual("无评分", rows[0]["总评分"])

    def test_build_teacher_score_table_sorts_by_total_score_descending(self):
        lower = self.make_summary_row("老师A")
        higher = self.make_summary_row("老师B")
        for metric_id, _ in MODULE.TEACHER_SCORE_EXPORT_METRICS:
            lower[f"metric_{metric_id}_total_normalized_avg"] = 4
            higher[f"metric_{metric_id}_total_normalized_avg"] = 5

        rows, _ = MODULE.build_teacher_score_table([lower, higher])

        self.assertEqual(["老师B", "老师A"], [row["老师"] for row in rows])

    def test_teacher_score_sort_preserves_sub_hundredth_total_differences(self):
        lower = self.make_summary_row("A老师")
        higher = self.make_summary_row("B老师")
        lower["metric_learning_effect_total_normalized_avg"] = 4.98
        lower["metric_responsibility_total_normalized_avg"] = 5
        lower["metric_charisma_total_normalized_avg"] = 4.99
        higher["metric_learning_effect_total_normalized_avg"] = 4.99
        higher["metric_responsibility_total_normalized_avg"] = 5
        higher["metric_charisma_total_normalized_avg"] = 4.99

        rows, _ = MODULE.build_teacher_score_table([lower, higher])

        self.assertEqual(["B老师", "A老师"], [row["老师"] for row in rows])
        self.assertEqual("4.993", rows[0]["总评分"])
        self.assertEqual("4.990", rows[1]["总评分"])

    def test_cumulative_scores_weight_monthly_scores_by_teacher_hours(self):
        first_month = self.make_summary_row("包天翊")
        first_month["teacher_total_hours"] = 10
        second_month = self.make_summary_row("包天翊")
        second_month["teacher_total_hours"] = 30
        for metric_id, _ in MODULE.TEACHER_SCORE_EXPORT_METRICS:
            first_month[f"metric_{metric_id}_total_normalized_avg"] = 5
            second_month[f"metric_{metric_id}_total_normalized_avg"] = 3

        summaries, scores = CUMULATIVE_MODULE.aggregate_monthly_summaries(
            [
                ("2026-05", [first_month]),
                ("2026-06", [second_month]),
            ]
        )

        self.assertEqual(40, summaries[0]["teacher_total_hours"])
        self.assertEqual(2, summaries[0]["report_month_count"])
        self.assertEqual("3.500", scores[0]["学习提升效果"])
        self.assertEqual("3.500", scores[0]["责任心与服务态度"])
        self.assertEqual("3.500", scores[0]["个人魅力"])
        self.assertEqual("3.500", scores[0]["总评分"])
        self.assertEqual(1, scores[0]["排名"])

    def test_cumulative_scores_ignore_legacy_average_when_value_count_is_zero(self):
        no_score_month = self.make_summary_row("无反馈老师", response_count=0)
        for metric_id, _ in MODULE.TEACHER_SCORE_EXPORT_METRICS:
            no_score_month[f"metric_{metric_id}_total_value_count"] = 0
            no_score_month[f"metric_{metric_id}_total_normalized_avg"] = 4.8

        summaries, scores = CUMULATIVE_MODULE.aggregate_monthly_summaries(
            [("2026-07", [no_score_month])]
        )

        self.assertEqual(
            "", summaries[0]["metric_learning_effect_total_weighted_avg"]
        )
        self.assertEqual("无评分", scores[0]["学习提升效果"])
        self.assertEqual("无评分", scores[0]["总评分"])
        self.assertEqual("", scores[0]["排名"])

    def test_cumulative_feedback_month_discovery_supports_range(self):
        with tempfile.TemporaryDirectory() as tmp:
            feedback_csv = Path(tmp) / "feedback.csv"
            self.write_csv(
                feedback_csv,
                ["提交时间"],
                [
                    {"提交时间": "2026/06/01"},
                    {"提交时间": "2026/07/12"},
                    {"提交时间": "2026/08/03"},
                ],
            )
            months = CUMULATIVE_MODULE.discover_feedback_source_months(
                feedback_csv,
                start_month="2026-07",
                end_month="2026-08",
            )
            self.assertEqual(["2026-07", "2026-08"], months)

    def test_cumulative_history_loader_uses_valid_monthly_outputs_through_cutoff(self):
        with tempfile.TemporaryDirectory() as tmp:
            history_root = Path(tmp)
            for month in ["2026-02", "2026-07"]:
                month_dir = history_root / month
                month_dir.mkdir()
                self.write_csv(
                    month_dir / "teacher_summary.csv",
                    ["teacher", "teacher_total_hours"],
                    [{"teacher": "包天翊", "teacher_total_hours": 10}],
                )
                source_kind = (
                    ', "source_kind": "official_provided_monthly_summary", '
                    '"summary_is_authoritative": true'
                    if month == "2026-07"
                    else ""
                )
                (month_dir / "run_meta.json").write_text(
                    f'{{"month": "{month}"{source_kind}}}',
                    encoding="utf-8",
                )

            results = CUMULATIVE_MODULE.load_historical_monthly_results(
                history_root,
                through_report_month="2026-06",
            )

            self.assertEqual(["2026-02"], sorted(results))
            self.assertEqual(
                "historical_monthly_output",
                results["2026-02"]["source_kind"],
            )

            all_results = CUMULATIVE_MODULE.load_historical_monthly_results(
                history_root,
            )
            self.assertEqual(["2026-02", "2026-07"], sorted(all_results))
            self.assertEqual(
                "official_provided_monthly_summary",
                all_results["2026-07"]["source_kind"],
            )
            self.assertTrue(
                all_results["2026-07"]["summary_is_authoritative"],
            )

    def test_cumulative_legacy_detail_scores_map_to_current_total_metrics(self):
        record = CUMULATIVE_MODULE.feedback_record_from_detail_row(
            {
                "teacher": "包天翊",
                "student": "Alice",
                "score_learning_effect_student": "4",
                "score_responsibility": "5",
                "score_charisma": "3",
                "score_recommendation": "9",
            }
        )

        self.assertEqual(4, record.scores["learning_effect_student"])
        self.assertEqual(5, record.scores["responsibility_student"])
        self.assertEqual(3, record.scores["charisma_student"])
        self.assertEqual(9, record.scores["recommendation_student"])

    def test_cumulative_detail_rebuild_applies_teacher_name_map(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            schedule_csv = tmp_path / "schedule.csv"
            self.write_csv(
                schedule_csv,
                ["上课时间", "老师", "学生", "课程时长", "课程类型", "临时取消"],
                [{"上课时间": "2026/03/02 10:00", "老师": "高老师", "学生": "Alice", "课程时长": "2", "课程类型": "1v1", "临时取消": ""}],
            )
            name_map_csv = tmp_path / "name_mapping.csv"
            self.write_csv(
                name_map_csv,
                ["entity", "raw", "normalized", "notes"],
                [{"entity": "teacher", "raw": "高", "normalized": "高志勇", "notes": ""}],
            )
            detail_csv = tmp_path / "respondent_detail.csv"
            self.write_csv(
                detail_csv,
                ["teacher", "student", "score_learning_effect_student"],
                [{"teacher": "高", "student": "Alice", "score_learning_effect_student": "5"}],
            )

            result = CUMULATIVE_MODULE.rebuild_historical_result_from_detail(
                report_month="2026-03",
                detail_path=detail_csv,
                schedule_csv=schedule_csv,
                name_map_csv=name_map_csv,
                include_cancelled=False,
                max_duration_hours=8.0,
                exclude_course_type_keywords=[],
                excluded_teachers=set(),
            )

            self.assertEqual(["高志勇"], [row["teacher"] for row in result["summary_rows"]])
            self.assertEqual(2, float(result["summary_rows"][0]["teacher_total_hours"]))

    def test_read_teachers_splits_multi_select_cell(self):
        teacher_map = {"高": "高志勇"}
        self.assertEqual(["蒋思芸", "张劭景"], MODULE.read_teachers("蒋思芸、张劭景", {}))
        self.assertEqual(["蒋思芸", "张劭景", "高志勇"], MODULE.read_teachers(" 蒋思芸 ,张劭景，，高老师、蒋思芸", teacher_map))
        self.assertEqual(["黄钢"], MODULE.read_teachers("黄钢", {}))
        self.assertEqual([], MODULE.read_teachers("", {}))
        # 别名套完再去重：两种写法是同一个人只记一次
        self.assertEqual(["高志勇"], MODULE.read_teachers("高老师、高志勇", teacher_map))

    def test_read_schedule_credits_every_teacher_full_hours_but_student_once(self):
        with tempfile.TemporaryDirectory() as tmp:
            schedule_csv = Path(tmp) / "schedule.csv"
            self.write_csv(
                schedule_csv,
                ["上课时间", "老师", "学生", "课程时长", "课程类型", "临时取消"],
                [
                    {"上课时间": "2026/04/08 10:00", "老师": "蒋思芸、张劭景", "学生": "Alice", "课程时长": "2", "课程类型": "雅思", "临时取消": ""},
                    {"上课时间": "2026/04/09 10:00", "老师": "蒋思芸,张劭景", "学生": "Bob", "课程时长": "1", "课程类型": "雅思", "临时取消": ""},
                    {"上课时间": "2026/04/10 10:00", "老师": "黄钢", "学生": "Alice", "课程时长": "1.5", "课程类型": "雅思", "临时取消": ""},
                    {"上课时间": "2026/04/11 10:00", "老师": "", "学生": "Alice", "课程时长": "3", "课程类型": "雅思", "临时取消": ""},
                ],
            )
            teacher_hours, pair_hours, student_hours, stats = MODULE.read_schedule(
                schedule_csv, "2026-04", False, 8.0, [], {}, {}
            )
        self.assertEqual({"蒋思芸": 3.0, "张劭景": 3.0, "黄钢": 1.5}, dict(teacher_hours))
        self.assertEqual(2.0, pair_hours[("张劭景", "Alice")])
        self.assertEqual(1.0, pair_hours[("蒋思芸", "Bob")])
        self.assertEqual({"Alice": 3.5, "Bob": 1.0}, dict(student_hours))
        self.assertEqual(1, stats["schedule_rows_missing_teacher_or_student"])

    def test_generate_report_keeps_one_row_per_teacher_for_joint_lessons(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            feedback_csv = tmp_path / "feedback.csv"
            schedule_csv = tmp_path / "schedule.csv"
            output_dir = tmp_path / "result"
            self.write_csv(
                feedback_csv,
                self.minimal_feedback_fieldnames(),
                [
                    {"提交时间": "2026/05/09", "老师姓名": teacher, "学生姓名": "Alice", "身份": "学生本人", "【学生】个人魅力": "非常出色，深深吸引我投入学习"}
                    for teacher in ("蒋思芸", "张劭景")
                ],
            )
            self.write_csv(
                schedule_csv,
                ["上课时间", "老师", "学生", "课程时长", "课程类型", "临时取消"],
                [{"上课时间": "2026/04/08 10:00", "老师": "蒋思芸、张劭景", "学生": "Alice-001", "课程时长": "2", "课程类型": "雅思", "临时取消": ""}],
            )
            MODULE.generate_monthly_feedback_report(
                month="2026-04",
                feedback_csv=feedback_csv,
                schedule_csv=schedule_csv,
                output_dir=output_dir,
                feedback_start_date="2026-05-01",
                feedback_end_date="2026-05-11",
            )
            with (output_dir / "teacher_summary.csv").open(encoding="utf-8-sig") as summary_file:
                summary = {row["teacher"]: row for row in csv.DictReader(summary_file)}
        self.assertEqual({"蒋思芸", "张劭景"}, set(summary))
        for row in summary.values():
            self.assertEqual(2.0, float(row["teacher_total_hours"]))
            self.assertEqual(1, int(row["matched_response_record_count"]))

    def test_generate_report_writes_teacher_scores_csv(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            feedback_csv = tmp_path / "feedback.csv"
            schedule_csv = tmp_path / "schedule.csv"
            output_dir = tmp_path / "result"
            self.write_csv(
                feedback_csv,
                self.minimal_feedback_fieldnames(),
                [
                    {
                        "提交时间": "2026/05/09",
                        "老师姓名": "黄钢",
                        "学生姓名": "Alice",
                        "身份": "学生本人",
                        "【学生】个人魅力": "非常出色，深深吸引我投入学习",
                    }
                ],
            )
            self.write_csv(
                schedule_csv,
                ["上课时间", "老师", "学生", "课程时长", "课程类型", "临时取消"],
                [
                    {
                        "上课时间": "2026/04/08 10:00",
                        "老师": "黄钢",
                        "学生": "Alice-001",
                        "课程时长": "2",
                        "课程类型": "雅思",
                        "临时取消": "",
                    }
                ],
            )
            MODULE.generate_monthly_feedback_report(
                month="2026-04",
                feedback_csv=feedback_csv,
                schedule_csv=schedule_csv,
                output_dir=output_dir,
                feedback_start_date="2026-05-01",
                feedback_end_date="2026-05-11",
            )
            scores_path = output_dir / "teacher_scores.csv"
            self.assertTrue(scores_path.exists())
            with scores_path.open(encoding="utf-8-sig") as scores_file:
                rows = list(csv.DictReader(scores_file))
            self.assertEqual("黄钢", rows[0]["老师"])
            self.assertEqual("5.000", rows[0]["个人魅力"])

    def test_read_feedback_latest_uses_offset_month(self):
        with tempfile.TemporaryDirectory() as tmp:
            feedback_csv = Path(tmp) / "feedback.csv"
            self.write_csv(
                feedback_csv,
                ["提交时间", "老师名", "学员名", "填写人身份"],
                [
                    {
                        "提交时间": "2026/02/05",
                        "老师名": "包天翊",
                        "学员名": "Freddie",
                        "填写人身份": "学生",
                    },
                    {
                        "提交时间": "2026/03/09",
                        "老师名": "包天翊",
                        "学员名": "Freddie",
                        "填写人身份": "学生",
                    },
                    {
                        "提交时间": "2026/03/09",
                        "老师名": "包天翊",
                        "学员名": "Morgan",
                        "填写人身份": "学生",
                    },
                ],
            )

            records, stats = MODULE.read_feedback_latest(
                feedback_csv=feedback_csv,
                month="2026-02",
                identity_filter=None,
                teacher_map={},
                student_map={},
                feedback_month_offset=1,
            )

            self.assertEqual(2, len(records))
            self.assertEqual(2, stats["feedback_rows_in_month"])
            self.assertEqual({"Freddie", "Morgan"}, {r["student"] for r in records})

    def test_read_feedback_latest_can_keep_first_submission(self):
        with tempfile.TemporaryDirectory() as tmp:
            feedback_csv = Path(tmp) / "feedback.csv"
            rows = [
                {"提交时间": f"2026/03/0{day} 10:00", "老师姓名": "包天翊", "学生姓名": "Freddie", "身份": "学生本人"}
                for day in (9, 5, 7)
            ]
            self.write_csv(feedback_csv, ["提交时间", "老师姓名", "学生姓名", "身份"], rows)
            kept = {}
            for keep in ("first", "last"):
                records, _ = MODULE.read_feedback_latest(
                    feedback_csv=feedback_csv,
                    month="2026-02",
                    identity_filter=None,
                    teacher_map={},
                    student_map={},
                    dedupe_keep=keep,
                )
                self.assertEqual(1, len(records))
                kept[keep] = records[0]["submitted_at"].day
            self.assertEqual({"first": 5, "last": 9}, kept)

    def test_read_feedback_latest_supports_explicit_feedback_window(self):
        with tempfile.TemporaryDirectory() as tmp:
            feedback_csv = Path(tmp) / "feedback.csv"
            self.write_csv(
                feedback_csv,
                ["提交时间", "老师名", "学员名", "填写人身份"],
                [
                    {
                        "提交时间": "2026/03/26",
                        "老师名": "包天翊",
                        "学员名": "Freddie",
                        "填写人身份": "学生",
                    },
                    {
                        "提交时间": "2026/03/27",
                        "老师名": "包天翊",
                        "学员名": "Freddie",
                        "填写人身份": "学生",
                    },
                    {
                        "提交时间": "2026/04/09",
                        "老师名": "包天翊",
                        "学员名": "Morgan",
                        "填写人身份": "学生",
                    },
                    {
                        "提交时间": "2026/04/13",
                        "老师名": "包天翊",
                        "学员名": "Basil",
                        "填写人身份": "学生",
                    },
                ],
            )

            records, stats = MODULE.read_feedback_latest(
                feedback_csv=feedback_csv,
                month="2026-03",
                identity_filter=None,
                teacher_map={},
                student_map={},
                feedback_month_offset=1,
                feedback_start_date="2026-03-27",
                feedback_end_date="2026-04-12",
            )

            self.assertEqual(2, len(records))
            self.assertEqual(2, stats["feedback_rows_in_month"])
            self.assertEqual({"Freddie", "Morgan"}, {r["student"] for r in records})

    def test_read_feedback_latest_supports_day_first_dates_with_optional_time(self):
        with tempfile.TemporaryDirectory() as tmp:
            feedback_csv = Path(tmp) / "feedback.csv"
            self.write_csv(
                feedback_csv,
                ["提交时间", "老师名", "学员名", "填写人身份"],
                [
                    {
                        "提交时间": "8/08/2026",
                        "老师名": "Kevin Liu",
                        "学员名": "Alice",
                        "填写人身份": "学生",
                    },
                    {
                        "提交时间": "10/08/2026 09:30",
                        "老师名": "Kevin Liu",
                        "学员名": "Bob",
                        "填写人身份": "学生",
                    },
                    {
                        "提交时间": "13/08/2026 09:30:15",
                        "老师名": "Kevin Liu",
                        "学员名": "Freddie",
                        "填写人身份": "家长/监护人",
                    },
                ],
            )

            records, stats = MODULE.read_feedback_latest(
                feedback_csv=feedback_csv,
                month="2026-07",
                identity_filter=None,
                teacher_map={},
                student_map={},
                feedback_start_date="2026-08-01",
                feedback_end_date="2026-08-31",
            )

            self.assertEqual(3, len(records))
            self.assertEqual(0, stats["feedback_rows_invalid_date"])
            self.assertEqual({"Alice", "Bob", "Freddie"}, {r["student"] for r in records})

    def test_generate_report_rejects_unrecognized_feedback_dates(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            feedback_csv = tmp_path / "feedback.csv"
            schedule_csv = tmp_path / "schedule.csv"
            self.write_csv(
                feedback_csv,
                ["提交时间", "老师姓名", "学生姓名", "身份"],
                [
                    {
                        "提交时间": "2026_08_13",
                        "老师姓名": "Kevin Liu",
                        "学生姓名": "Alice",
                        "身份": "学生本人",
                    }
                ],
            )
            self.write_csv(
                schedule_csv,
                ["上课时间", "老师", "学生", "课程时长", "课程类型", "临时取消"],
                [
                    {
                        "上课时间": "2026/07/08 10:00",
                        "老师": "Kevin Liu",
                        "学生": "Alice-001",
                        "课程时长": "2",
                        "课程类型": "雅思",
                        "临时取消": "",
                    }
                ],
            )

            with self.assertRaisesRegex(
                SystemExit,
                "反馈表.*提交时间.*无法识别.*2026_08_13",
            ):
                MODULE.generate_monthly_feedback_report(
                    month="2026-07",
                    feedback_csv=feedback_csv,
                    schedule_csv=schedule_csv,
                    output_dir=tmp_path / "result",
                    feedback_start_date="2026-08-01",
                    feedback_end_date="2026-08-31",
                )

    def test_generate_report_rejects_empty_feedback_window(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            feedback_csv = tmp_path / "feedback.csv"
            schedule_csv = tmp_path / "schedule.csv"
            self.write_csv(
                feedback_csv,
                ["提交时间", "老师姓名", "学生姓名", "身份"],
                [
                    {
                        "提交时间": "2026/08/13",
                        "老师姓名": "Kevin Liu",
                        "学生姓名": "Alice",
                        "身份": "学生本人",
                    }
                ],
            )
            self.write_csv(
                schedule_csv,
                ["上课时间", "老师", "学生", "课程时长", "课程类型", "临时取消"],
                [
                    {
                        "上课时间": "2026/07/08 10:00",
                        "老师": "Kevin Liu",
                        "学生": "Alice-001",
                        "课程时长": "2",
                        "课程类型": "雅思",
                        "临时取消": "",
                    }
                ],
            )

            with self.assertRaisesRegex(SystemExit, "反馈时间范围内没有数据"):
                MODULE.generate_monthly_feedback_report(
                    month="2026-07",
                    feedback_csv=feedback_csv,
                    schedule_csv=schedule_csv,
                    output_dir=tmp_path / "result",
                    feedback_start_date="2026-09-01",
                    feedback_end_date="2026-09-30",
                )

    def test_generate_report_rejects_feedback_without_recognized_score_fields(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            feedback_csv = tmp_path / "feedback.csv"
            schedule_csv = tmp_path / "schedule.csv"
            self.write_csv(
                feedback_csv,
                ["提交时间", "老师姓名", "学生姓名", "身份", "未知评分列"],
                [
                    {
                        "提交时间": "13/08/2026",
                        "老师姓名": "Kevin Liu",
                        "学生姓名": "Alice",
                        "身份": "学生本人",
                        "未知评分列": "5",
                    }
                ],
            )
            self.write_csv(
                schedule_csv,
                ["上课时间", "老师", "学生", "课程时长", "课程类型", "临时取消"],
                [
                    {
                        "上课时间": "2026/07/08 10:00",
                        "老师": "Kevin Liu",
                        "学生": "Alice-001",
                        "课程时长": "2",
                        "课程类型": "雅思",
                        "临时取消": "",
                    }
                ],
            )

            with self.assertRaisesRegex(SystemExit, "没有识别到任何有效评分"):
                MODULE.generate_monthly_feedback_report(
                    month="2026-07",
                    feedback_csv=feedback_csv,
                    schedule_csv=schedule_csv,
                    output_dir=tmp_path / "result",
                    feedback_start_date="2026-08-01",
                    feedback_end_date="2026-08-31",
                )

    def test_teacher_summary_counts_raw_feedback_records(self):
        raw_feedback_records = [
            {
                "teacher": "包天翊",
                "student": "Rowan",
                "identity": "学生",
                "submitted_at": None,
                "raw_row": {},
            },
            {
                "teacher": "包天翊",
                "student": "Rowan",
                "identity": "家长/监护人",
                "submitted_at": None,
                "raw_row": {},
            },
            {
                "teacher": "包天翊",
                "student": "Morgan",
                "identity": "学生",
                "submitted_at": None,
                "raw_row": {},
            },
        ]

        merged_records = [
            MODULE.FeedbackRecord(
                teacher="包天翊",
                student="Rowan",
                student_raw_name="Rowan",
                identity="合并",
                source_identities="学生|家长/监护人",
                submitted_at="2026-03-09 00:00:00",
                scores={field["id"]: None for field in MODULE.NUMERIC_SCORE_FIELDS},
            ),
            MODULE.FeedbackRecord(
                teacher="包天翊",
                student="Morgan",
                student_raw_name="Morgan",
                identity="合并",
                source_identities="学生",
                submitted_at="2026-03-09 00:00:00",
                scores={field["id"]: None for field in MODULE.NUMERIC_SCORE_FIELDS},
            ),
        ]
        MODULE.apply_weights(
            records=merged_records,
            teacher_total_hours={"包天翊": 4.0},
            teacher_student_hours={("包天翊", "Rowan"): 2.0, ("包天翊", "Morgan"): 2.0},
            student_total_hours={"Rowan": 2.0, "Morgan": 2.0},
        )

        summary = MODULE.build_teacher_summary(
            records=merged_records,
            teacher_total_hours={"包天翊": 4.0},
            teacher_student_hours={("包天翊", "Rowan"): 2.0, ("包天翊", "Morgan"): 2.0},
            raw_feedback_records=raw_feedback_records,
        )

        self.assertEqual("3", str(summary[0]["response_record_count"]))
        self.assertEqual("2", str(summary[0]["merged_response_record_count"]))

    def test_teacher_summary_fills_missing_student_scores_with_month_metric_average(self):
        raw_feedback_records = [
            {
                "teacher": "老师A",
                "student": "学生1",
                "identity": "学生",
                "submitted_at": None,
                "raw_row": {},
            },
            {
                "teacher": "老师B",
                "student": "学生3",
                "identity": "学生",
                "submitted_at": None,
                "raw_row": {},
            },
        ]

        score_template = {field["id"]: None for field in MODULE.NUMERIC_SCORE_FIELDS}
        rec_a = MODULE.FeedbackRecord(
            teacher="老师A",
            student="学生1",
            student_raw_name="学生1",
            identity="合并",
            source_identities="学生",
            submitted_at="2026-05-09 00:00:00",
            scores={**score_template, "responsibility_student": 5.0},
        )
        rec_b = MODULE.FeedbackRecord(
            teacher="老师B",
            student="学生3",
            student_raw_name="学生3",
            identity="合并",
            source_identities="学生",
            submitted_at="2026-05-09 00:00:00",
            scores={**score_template, "responsibility_student": 3.0},
        )
        records = [rec_a, rec_b]

        MODULE.apply_weights(
            records=records,
            teacher_total_hours={"老师A": 4.0, "老师B": 4.0},
            teacher_student_hours={
                ("老师A", "学生1"): 2.0,
                ("老师A", "学生2"): 2.0,
                ("老师B", "学生3"): 4.0,
            },
            student_total_hours={"学生1": 2.0, "学生2": 2.0, "学生3": 4.0},
        )

        summary = MODULE.build_teacher_summary(
            records=records,
            teacher_total_hours={"老师A": 4.0, "老师B": 4.0},
            teacher_student_hours={
                ("老师A", "学生1"): 2.0,
                ("老师A", "学生2"): 2.0,
                ("老师B", "学生3"): 4.0,
            },
            raw_feedback_records=raw_feedback_records,
        )

        summary_by_teacher = {row["teacher"]: row for row in summary}
        teacher_a = summary_by_teacher["老师A"]

        self.assertEqual("1", str(teacher_a["response_record_count"]))
        self.assertEqual("1", str(teacher_a["metric_responsibility_total_value_count"]))
        self.assertEqual("0.5", str(teacher_a["coverage_rate"]))
        self.assertAlmostEqual(
            4.333333,
            float(teacher_a["metric_responsibility_total_normalized_avg"]),
            places=5,
        )

    def test_breakdown_only_fills_students_nobody_rated(self):
        # 学生1 本人评 5、学生2 家长评 5、学生3 没人评；老师B 把当月学生 / 家长均分拉低
        template = {field["id"]: None for field in MODULE.NUMERIC_SCORE_FIELDS}

        def record(teacher, student, **scores):
            return MODULE.FeedbackRecord(
                teacher=teacher, student=student, student_raw_name=student, identity="合并",
                source_identities="", submitted_at="2026-05-09 00:00:00", scores={**template, **scores},
            )

        def summarize(hours):
            totals = {}
            for (teacher, _), value in hours.items():
                totals[teacher] = totals.get(teacher, 0.0) + value
            records = [
                record("老师A", "学生1", responsibility_student=5.0),
                record("老师A", "学生2", responsibility_parent=5.0),
                record("老师B", "学生4", responsibility_student=3.0, responsibility_parent=3.0),
            ]
            MODULE.apply_weights(records, totals, hours, {})
            rows = MODULE.build_teacher_summary(records, totals, hours, [])
            row = next(item for item in rows if item["teacher"] == "老师A")
            return [float(row[f"metric_responsibility_{v}_normalized_avg"]) for v in ("total", "student", "parent")]

        covered = {("老师A", "学生1"): 2.0, ("老师A", "学生2"): 2.0, ("老师B", "学生4"): 4.0}
        self.assertEqual([5.0, 5.0, 5.0], summarize(covered))

        # 学生3 两方都没评：总、学生、家长三列都补当月均分
        total, student, parent = summarize({**covered, ("老师A", "学生3"): 4.0})
        self.assertAlmostEqual(5 * 0.5 + (5 * 0.5 + 3) / 1.5 * 0.5, total, places=5)
        fill = (5 * 0.25 + 3) / 1.25
        self.assertAlmostEqual((5 * 0.25 + fill * 0.5) / 0.75, student, places=5)
        self.assertAlmostEqual(student, parent, places=5)

    def test_teacher_summary_does_not_assign_month_average_without_any_score(self):
        score_template = {field["id"]: None for field in MODULE.NUMERIC_SCORE_FIELDS}
        scored_record = MODULE.FeedbackRecord(
            teacher="有反馈老师",
            student="学生1",
            student_raw_name="学生1",
            identity="合并",
            source_identities="学生",
            submitted_at="2026-05-09 00:00:00",
            scores={**score_template, "responsibility_student": 5.0},
        )
        MODULE.apply_weights(
            records=[scored_record],
            teacher_total_hours={"有反馈老师": 2.0, "无反馈老师": 2.0},
            teacher_student_hours={
                ("有反馈老师", "学生1"): 2.0,
                ("无反馈老师", "学生2"): 2.0,
            },
            student_total_hours={"学生1": 2.0, "学生2": 2.0},
        )

        summary = MODULE.build_teacher_summary(
            records=[scored_record],
            teacher_total_hours={"有反馈老师": 2.0, "无反馈老师": 2.0},
            teacher_student_hours={
                ("有反馈老师", "学生1"): 2.0,
                ("无反馈老师", "学生2"): 2.0,
            },
            raw_feedback_records=[
                {
                    "teacher": "有反馈老师",
                    "student": "学生1",
                    "identity": "学生",
                    "submitted_at": None,
                    "raw_row": {},
                }
            ],
        )
        no_score = {row["teacher"]: row for row in summary}["无反馈老师"]

        self.assertEqual(0, no_score["metric_responsibility_total_value_count"])
        self.assertEqual("", no_score["metric_responsibility_total_raw_avg"])
        self.assertEqual("", no_score["metric_responsibility_total_normalized_avg"])

    def test_filter_excluded_teachers_removes_them_from_outputs(self):
        records = [
            MODULE.FeedbackRecord(
                teacher="窦",
                student="A",
                student_raw_name="A",
                identity="合并",
                source_identities="学生",
                submitted_at="2026-05-09 00:00:00",
                scores={field["id"]: None for field in MODULE.NUMERIC_SCORE_FIELDS},
            ),
            MODULE.FeedbackRecord(
                teacher="蒋妍",
                student="B",
                student_raw_name="B",
                identity="合并",
                source_identities="学生",
                submitted_at="2026-05-09 00:00:00",
                scores={field["id"]: None for field in MODULE.NUMERIC_SCORE_FIELDS},
            ),
            MODULE.FeedbackRecord(
                teacher="黄钢",
                student="C",
                student_raw_name="C",
                identity="合并",
                source_identities="学生",
                submitted_at="2026-05-09 00:00:00",
                scores={field["id"]: None for field in MODULE.NUMERIC_SCORE_FIELDS},
            ),
        ]
        teacher_total_hours = {"窦": 1.0, "蒋妍": 2.0, "黄钢": 3.0}
        teacher_student_hours = {("窦", "A"): 1.0, ("蒋妍", "B"): 2.0, ("黄钢", "C"): 3.0}
        raw_feedback_records = [
            {"teacher": "窦", "student": "A"},
            {"teacher": "蒋妍", "student": "B"},
            {"teacher": "黄钢", "student": "C"},
        ]

        filtered = MODULE.filter_excluded_teachers(
            records=records,
            teacher_total_hours=teacher_total_hours,
            teacher_student_hours=teacher_student_hours,
            raw_feedback_records=raw_feedback_records,
            excluded_teachers={"窦", "蒋妍"},
        )

        self.assertEqual(["黄钢"], [r.teacher for r in filtered["records"]])
        self.assertEqual({"黄钢": 3.0}, filtered["teacher_total_hours"])
        self.assertEqual({("黄钢", "C"): 3.0}, filtered["teacher_student_hours"])
        self.assertEqual([{"teacher": "黄钢", "student": "C"}], filtered["raw_feedback_records"])

    def test_filter_excluded_students_drops_their_hours_from_coverage_denominator(self):
        records = [
            MODULE.FeedbackRecord(
                teacher="Jack",
                student="应评",
                student_raw_name="应评",
                identity="合并",
                source_identities="学生",
                submitted_at="2026-11-01 00:00:00",
                scores={field["id"]: 5 for field in MODULE.NUMERIC_SCORE_FIELDS},
                matched=True,
            ),
            MODULE.FeedbackRecord(
                teacher="Jack",
                student="内部试听",
                student_raw_name="内部试听",
                identity="合并",
                source_identities="学生",
                submitted_at="2026-11-01 00:00:00",
                scores={field["id"]: None for field in MODULE.NUMERIC_SCORE_FIELDS},
                matched=False,
            ),
        ]
        teacher_student_hours = {("Jack", "应评"): 60.0, ("Jack", "内部试听"): 40.0}
        teacher_total_hours = {"Jack": 100.0}
        raw_feedback_records = [
            {"teacher": "Jack", "student": "应评"},
            {"teacher": "Jack", "student": "内部试听"},
        ]

        filtered = MODULE.filter_excluded_students(
            records=records,
            teacher_total_hours=teacher_total_hours,
            teacher_student_hours=teacher_student_hours,
            raw_feedback_records=raw_feedback_records,
            excluded_students={"内部试听"},
        )
        summary = MODULE.build_teacher_summary(
            records=filtered["records"],
            teacher_total_hours=filtered["teacher_total_hours"],
            teacher_student_hours=filtered["teacher_student_hours"],
            raw_feedback_records=filtered["raw_feedback_records"],
        )
        row = {item["teacher"]: item for item in summary}["Jack"]

        self.assertEqual({"Jack": 60.0}, filtered["teacher_total_hours"])
        self.assertEqual({("Jack", "应评"): 60.0}, filtered["teacher_student_hours"])
        self.assertEqual(1.0, float(row["coverage_rate"]))
        self.assertEqual(60.0, float(row["teacher_total_hours"]))

    def test_generate_monthly_feedback_report_writes_outputs(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            feedback_csv = tmp_path / "feedback.csv"
            schedule_csv = tmp_path / "schedule.csv"
            output_dir = tmp_path / "result"

            feedback_rows = [
                {
                    "提交时间": "2026/05/09",
                    "老师姓名": "黄钢",
                    "学生姓名": "Alice",
                    "身份": "学生本人",
                    "【学生】责任心与服务态度": "是的，始终如此，非常满意",
                    "【学生】推荐值": "10",
                }
            ]
            self.write_csv(
                feedback_csv,
                self.minimal_feedback_fieldnames(),
                feedback_rows,
            )
            self.write_csv(
                schedule_csv,
                ["上课时间", "老师", "学生", "课程时长", "课程类型", "临时取消"],
                [
                    {
                        "上课时间": "2026/04/08 10:00",
                        "老师": "黄钢",
                        "学生": "Alice-001",
                        "课程时长": "2",
                        "课程类型": "雅思",
                        "临时取消": "",
                    }
                ],
            )

            result = MODULE.generate_monthly_feedback_report(
                month="2026-04",
                feedback_csv=feedback_csv,
                schedule_csv=schedule_csv,
                output_dir=output_dir,
                feedback_start_date="2026-05-01",
                feedback_end_date="2026-05-11",
            )

            self.assertTrue((output_dir / "teacher_summary.csv").exists())
            self.assertTrue((output_dir / "run_meta.json").exists())
            self.assertEqual("2026-04", result["run_meta"]["month"])
            self.assertEqual("2026-05-01", result["run_meta"]["feedback_start_date"])
            self.assertEqual(1, len(result["summary_rows"]))

    def test_compute_chart_highlight_flags_treats_five_point_full_score_majority_as_top_half(self):
        flags = MODULE.compute_chart_highlight_flags(
            values=[5.0, 5.0, 5.0, 4.8],
            scale_max=5,
            is_percent=False,
        )

        self.assertEqual([True, True, True, False], flags)

    def test_dashboard_html_keeps_feedback_count_and_total_hours_in_tooltip_and_draws_score_above_bars(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "dashboard.html"
            summary_rows = [self.make_summary_row("包天翊")]
            feedback_records = [
                MODULE.FeedbackRecord(
                    teacher="包天翊",
                    student="Morgan",
                    student_raw_name="Morgan",
                    identity="学生",
                    source_identities="学生",
                    submitted_at="2026-03-09 00:00:00",
                    scores={field["id"]: 5 for field in MODULE.NUMERIC_SCORE_FIELDS},
                    matched=True,
                    student_teacher_hours=2,
                )
            ]

            MODULE.write_dashboard_html(out, "2026-02", summary_rows, feedback_records)
            html = out.read_text(encoding="utf-8")

            self.assertIn("tooltip", html)
            self.assertIn("反馈数:", html)
            self.assertIn("课时总数:", html)
            self.assertIn("totalHours", html)
            self.assertNotIn("feedbackCountPlugin", html)
            self.assertIn('id: "barValueLabelPlugin"', html)
            self.assertIn("afterDatasetsDraw", html)

    def test_dashboard_html_sorts_equal_displayed_scores_by_total_hours(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "dashboard.html"
            low_hours = self.make_summary_row("老师A")
            high_hours = self.make_summary_row("老师B")
            low_hours["teacher_total_hours"] = 4
            high_hours["teacher_total_hours"] = 8

            MODULE.write_dashboard_html(out, "2026-02", [low_hours, high_hours], [])
            html = out.read_text(encoding="utf-8")

            self.assertIn("function getDisplaySortValue", html)
            self.assertIn("const displayPrecision = metric.isPercent ? 1 : 3;", html)
            self.assertIn("function compareMetricRows(metric, a, b)", html)
            self.assertIn("const hourDiff = b.totalHours - a.totalHours;", html)
            self.assertIn("sort((a, b) => compareMetricRows(metric, a, b))", html)
            self.assertIn("展示分值相同按总课时", html)

    def test_dashboard_html_can_exclude_teachers_from_display(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "dashboard.html"
            MODULE.write_dashboard_html(
                out,
                "2026-02",
                [self.make_summary_row("老师A"), self.make_summary_row("老师B")],
                [],
            )
            html = out.read_text(encoding="utf-8")

            self.assertIn('id="teacherFilterList"', html)
            self.assertIn('id="teacherFilterSearch"', html)
            self.assertIn('id="clearTeacherFilter"', html)
            self.assertIn('class="teacher-filter-popover"', html)
            self.assertIn('id="excludedTeacherChips"', html)
            self.assertNotIn('<section class="teacher-filter"', html)
            self.assertIn("const excludedTeachers = new Set();", html)
            self.assertIn("function getVisibleRows", html)
            self.assertIn("return getVisibleRows().map", html)
            self.assertIn("const bodyRows = getVisibleRows()", html)

    def test_dashboard_html_supports_saved_detail_rows_for_template_refresh(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "dashboard.html"
            summary_rows = [self.make_summary_row("老师A")]
            detail_rows = [
                {
                    "teacher": "老师A",
                    "student": "学员A",
                    "student_raw_name": "学员A",
                    "student_teacher_hours": "6.5",
                    "matched": "1",
                    "score_learning_effect_student": "5",
                }
            ]

            MODULE.write_dashboard_html(
                out,
                "2026-02",
                summary_rows,
                [],
                detail_rows_override=detail_rows,
            )
            html = out.read_text(encoding="utf-8")

            self.assertIn('"student_raw_name": "学员A"', html)
            self.assertIn('"student_teacher_hours": "6.5"', html)
            self.assertIn('"score_learning_effect_student": "5"', html)

    def test_dashboard_html_emphasizes_chart_card_without_changing_layout(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "dashboard.html"
            summary_rows = [self.make_summary_row("包天翊")]

            MODULE.write_dashboard_html(out, "2026-02", summary_rows, [])
            html = out.read_text(encoding="utf-8")

            self.assertIn('class="card chart-card"', html)
            self.assertIn(".chart-card .chart-wrap", html)
            self.assertIn('id="textTable"', html)
            self.assertNotIn('id="overviewStats"', html)

    def test_dashboard_html_shows_and_exports_every_visible_teacher(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "dashboard.html"
            summary_rows = [self.make_summary_row(f"老师{index:02d}") for index in range(30)]
            for row in summary_rows[20:]:
                row["response_record_count"] = 0
                for metric in MODULE.METRIC_VIEWS:
                    for variant in metric["variants"]:
                        prefix = f"metric_{metric['id']}_{variant['id']}"
                        row[f"{prefix}_value_count"] = 0

            MODULE.write_dashboard_html(out, "2026-07", summary_rows, [])
            html = out.read_text(encoding="utf-8")

            self.assertNotIn("sortedRows.slice(0, 25)", html)
            self.assertNotIn("sortedRows.slice(0, 50)", html)
            self.assertIn("const chartRows = sortedRows;", html)
            self.assertIn("const body = sortedRows.map", html)
            self.assertIn('id="chartScroll"', html)
            self.assertIn('id="chartStage"', html)
            self.assertIn('id="downloadFullChart"', html)
            self.assertIn("function syncChartStageWidth", html)
            self.assertIn("function downloadFullChartPng", html)
            self.assertIn("chartRows.length > CHART_SCROLL_THRESHOLD", html)
            self.assertIn("exportCanvas.toBlob", html)
            self.assertNotIn("if (valueCount === null || valueCount <= 0) return null;", html)
            self.assertNotIn("if (responseCount <= 0) return null;", html)
            self.assertIn('id: "missingScoreLabelPlugin"', html)
            self.assertIn('ctx.fillText("暂无评分"', html)
            self.assertIn("value: hasScore ? value : null", html)
            self.assertIn("有评分：${scoredCount}", html)
            self.assertIn("暂无评分：${missingCount}", html)
            self.assertIn("rows.filter(row => row.hasScore && row.totalHours > 0)", html)

    def test_web_frontend_uses_separate_dashboard_page(self):
        index_html = (APP_ROOT / "public/index.html").read_text(encoding="utf-8")
        dashboard_page = APP_ROOT / "public/dashboard.html"

        self.assertTrue(dashboard_page.exists())
        self.assertIn("localStorage.setItem", index_html)
        self.assertIn('window.location.href = "/dashboard.html"', index_html)

        dashboard_html = dashboard_page.read_text(encoding="utf-8")
        self.assertIn('fetch("/api/render_dashboard"', dashboard_html)
        self.assertIn('file.name === "respondent_detail.csv"', dashboard_html)
        self.assertIn("refreshDashboardHtml(payload)", dashboard_html)


if __name__ == "__main__":
    unittest.main()
