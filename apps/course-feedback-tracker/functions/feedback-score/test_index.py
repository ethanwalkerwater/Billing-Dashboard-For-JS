"""python3 -m unittest discover -s functions/feedback-score -p 'test_*.py'（PYTHONPATH 指向 apps/teacher-feedback/scripts）"""
import copy
import unittest

import index

SCHEDULE = "上课时间,老师,学生,课程时长,课程类型,授课类型,临时取消\n" + "\n".join(
    [
        "2026-09-02 10:00:00,Valentina Lin,方小舟,2,IG数学,1v1,",
        "2026-09-03 10:00:00,数学杨老师,方小舟,1,IG数学,1v1,",
        "2026-09-05 10:00:00,邓老师（地理）,Zoe,1,IG地理,1v1,",
    ]
)
FEEDBACK = "提交时间,老师姓名,学生姓名,身份,【学生】学习提升效果,【学生】责任心与服务态度,【学生】个人魅力\n" + "\n".join(
    [
        "2026-10-01 10:00:00,Valentina 林,方小舟,学生本人,帮助非常大，进步明显,是的，始终如此，非常满意,非常出色，深深吸引我投入学习",
        # 同一身份第二份：keep=first 时不该覆盖第一份
        "2026-10-02 10:00:00,Valentina 林,方小舟,学生本人,帮助一般，提升有限,偶尔有所欠缺，但总体尚可,一般，课堂氛围较为平淡",
        "2026-10-01 11:00:00,数学杨,方小舟,学生本人,帮助较大，有一定提升,是的，始终如此，非常满意,较好，能够调动我的学习兴趣",
        "2026-10-01 12:00:00,邓老师(地理),Zoe,学生本人,帮助非常大，进步明显,是的，始终如此，非常满意,非常出色，深深吸引我投入学习",
    ]
)
BASE = {
    "courseMonth": "2026-09",
    "scheduleCsv": SCHEDULE,
    "feedbackCsv": FEEDBACK,
    "dedupeKeep": "first",
    "aliases": [{"kind": "teacher", "alias": "Valentina 林", "canonical": "Valentina Lin"}],
    "teacherNames": ["Valentina Lin", "数学杨老师", "邓老师(地理)"],
}


def historical_month(month, role="student", value=4, teacher="历史老师", student="示例学生", matched=True):
    return {"course_month": month, "detail": [
        {"student": student, "teacher": teacher, "matched": matched,
         "scores": {f"{dim}_{role}": value for dim in index.ADJUST_DIMS}},
    ]}


def current_rating(role="student", teacher="本月老师", student="示例学生", matched=True):
    return {"student": student, "teacher": teacher, "matched": matched,
            **{f"score_{dim}_{role}": 4 for dim in index.ADJUST_DIMS}}


class FeedbackScoreTest(unittest.TestCase):
    def test_aliases_display_names_fullwidth_and_first_submission(self):
        result = index.main(BASE)
        self.assertTrue(result["ok"], result.get("error"))
        by_teacher = {row["teacher"]: row for row in result["teachers"]}
        # 显示名还原成课表写法；全角括号与半角括号是同一个老师
        self.assertEqual({"Valentina Lin", "数学杨老师", "邓老师(地理)"}, set(by_teacher))
        # 只算第一份（5 分），第二份（3 分）不覆盖
        self.assertEqual(5.0, by_teacher["Valentina Lin"]["scores"]["learning_effect"])
        self.assertEqual(5.0, by_teacher["Valentina Lin"]["variants"]["learning_effect"]["student"])
        self.assertEqual(3, len(result["detail"]))

    def test_joint_lesson_credits_each_listed_teacher(self):
        # 课表「老师」多选：一格两位老师，每位各记全部课时（口径：课次、课时每位老师记全）；全角逗号也要认
        for cell in ("数学杨老师、邓老师（地理）", "数学杨老师，邓老师（地理）"):
            schedule = SCHEDULE + f"\n2026-09-06 10:00:00,{cell},Zoe,2,IG数学,1v1,"
            result = index.main({**BASE, "scheduleCsv": schedule})
            self.assertTrue(result["ok"], result.get("error"))
            hours = {row["teacher"]: row["hours"] for row in result["teachers"]}
            self.assertEqual({"Valentina Lin": 2.0, "数学杨老师": 3.0, "邓老师(地理)": 3.0}, hours, cell)

    def test_counts_feedback_submitted_inside_the_course_month(self):
        # 月中提前评价：9 月课程的答卷 9 月就交了（快照已按反馈课程月份筛好），不能因为不是 10 月提交就丢掉
        early = FEEDBACK.replace("2026-10-01", "2026-09-20").replace("2026-10-02", "2026-09-21")
        result = index.main({**BASE, "feedbackCsv": early})
        self.assertTrue(result["ok"], result.get("error"))
        self.assertEqual(3, len(result["detail"]))

    def test_history_overlay_keeps_published_totals_and_adds_breakdowns(self):
        # 历史表里存的已经是课表写法（导入时换过名）
        published = {"teacher": "Valentina Lin", "hours": 100, "responses": 9, "matchedResponses": 9, "coverage": 0.5,
                     "scores": {"learning_effect": 4.2, "responsibility": 4.3, "charisma": 4.4}}
        result = index.main({**BASE, "history": [published]})
        row = result["teachers"][0]
        self.assertEqual("Valentina Lin", row["teacher"])
        self.assertEqual(4.2, row["scores"]["learning_effect"])
        self.assertEqual(100, row["hours"])
        self.assertEqual(5.0, row["variants"]["learning_effect"]["student"])
        self.assertEqual(1, row["rank"])

    def test_four_counts_as_five_rules(self):
        fours = "帮助较大，有一定提升,大部分时候能做到，整体良好,较好，能够调动我的学习兴趣"
        feedback = FEEDBACK.split("\n")[0] + "\n" + "\n".join(
            [
                # 方小舟有 4 个不连续历史月份最高原始分为 4 → 评分标准高
                f"2026-10-01 10:00:00,Valentina 林,方小舟,学生本人,{fours}",
                f"2026-10-01 11:00:00,数学杨,方小舟,学生本人,{fours}",
                # Zoe 只有 3 个历史月份，不够历史门槛；学习提升效果连续 3 个月打 4 分 → 连续 4 分
                f"2026-10-01 12:00:00,邓老师(地理),Zoe,学生本人,{fours}",
            ]
        )
        streak = [{"student": "Zoe", "teacher": "邓老师(地理)", "matched": True, "scores": {"learning_effect_student": 4}}]
        prior = [historical_month(month, student="方小舟") for month in ("2026-01", "2026-02", "2026-04", "2026-05")]
        prior += [{"course_month": month, "detail": streak} for month in ("2026-06", "2026-07", "2026-08")]
        result = index.main({**BASE, "feedbackCsv": feedback, "priorDetails": prior})
        self.assertTrue(result["ok"], result.get("error"))
        scores = {row["teacher"]: row["scores"] for row in result["teachers"]}
        self.assertEqual(5.0, scores["Valentina Lin"]["charisma"])
        self.assertEqual(5.0, scores["数学杨老师"]["responsibility"])
        self.assertEqual(5.0, scores["邓老师(地理)"]["learning_effect"])
        self.assertEqual(4.0, scores["邓老师(地理)"]["charisma"])
        self.assertEqual({"streak": 1, "historical-strict-rater": 6}, result["stats"]["adjustedScores"])
        zoe = next(row for row in result["detail"] if row["student"] == "Zoe")
        # 明细保留原始分，另记被改的字段
        self.assertEqual(4.0, zoe["scores"]["learning_effect_student"])
        self.assertEqual({"learning_effect_student": "streak"}, zoe["adjusted"])

        # 中间有一个月没排课：不算连续
        broken = [{**streak[0], "matched": False}]
        prior[-2] = {"course_month": "2026-07", "detail": broken}
        result = index.main({**BASE, "feedbackCsv": feedback, "priorDetails": prior})
        self.assertEqual(4.0, {row["teacher"]: row["scores"] for row in result["teachers"]}["邓老师(地理)"]["learning_effect"])

    def test_strict_rater_needs_four_distinct_past_months_and_allows_one_teacher(self):
        prior = [historical_month(month) for month in ("2026-01", "2026-03", "2026-05", "2026-07")]
        rows = [current_rating()]
        expected = {0: {f"{dim}_student": "historical-strict-rater" for dim in index.ADJUST_DIMS}}
        self.assertEqual(expected, index.score_adjustments(rows, prior, [], "2026-09"))
        self.assertEqual({}, index.score_adjustments(rows, prior[:3], [], "2026-09"))
        # 多份答卷、重复月份、本月、未来和非法月份都不能凑出历史门槛
        invalid = [historical_month(month) for month in ("2026-09", "2026-10", "2026-00")]
        self.assertEqual({}, index.score_adjustments(rows, prior[:3] + prior[:3] + invalid, [], "2026-09"))
        self.assertEqual({}, index.score_adjustments([current_rating(), current_rating(teacher="另一老师")], [], [], "2026-09"))

    def test_strict_rater_checks_all_teachers_all_dimensions_and_raw_scores(self):
        prior = [historical_month(month) for month in ("2026-01", "2026-03", "2026-05", "2026-07")]
        for dim in index.ADJUST_DIMS:
            with self.subTest(dim=dim):
                past_five = historical_month("2025-12", teacher="其他老师")
                past_five["detail"][0]["scores"] = {f"{dim}_student": 5}
                self.assertEqual({}, index.score_adjustments([current_rating()], [past_five] + prior, [], "2026-09"))
                current_five = current_rating(teacher="其他老师")
                current_five[f"score_{dim}_student"] = 5
                self.assertEqual({}, index.score_adjustments([current_rating(), current_five], prior, [], "2026-09"))
        rows = [current_rating()]
        rows[0]["score_responsibility_student"] = 3
        rows[0]["score_charisma_student"] = None
        self.assertEqual({0: {"learning_effect_student": "historical-strict-rater"}}, index.score_adjustments(rows, prior, [], "2026-09"))
        # 只有 1～3 分的历史月不能充当「最高分为 4」的达标月
        prior[-1] = historical_month("2026-07", value=3)
        self.assertEqual({}, index.score_adjustments(rows, prior, [], "2026-09"))

    def test_strict_rater_separates_students_parents_and_ignores_unmatched_feedback(self):
        for role in index.ADJUST_ROLES:
            with self.subTest(role=role):
                prior = [historical_month(month, role=role) for month in ("2026-01", "2026-03", "2026-05", "2026-07")]
                expected = {0: {f"{dim}_{role}": "historical-strict-rater" for dim in index.ADJUST_DIMS}}
                other_role = "parent" if role == "student" else "student"
                prior.append(historical_month("2026-08", role=other_role, value=5))
                self.assertEqual(expected, index.score_adjustments([current_rating(role)], prior, [], "2026-09"))
                self.assertEqual({}, index.score_adjustments([current_rating(other_role)], prior, [], "2026-09"))
                self.assertEqual({}, index.score_adjustments([current_rating(role, student="其他学生")], prior, [], "2026-09"))
                self.assertEqual({}, index.score_adjustments([current_rating(role, matched=False)], prior, [], "2026-09"))
                prior[0]["detail"][0]["matched"] = False
                self.assertEqual({}, index.score_adjustments([current_rating(role)], prior, [], "2026-09"))

    def test_strict_rater_uses_student_aliases_without_mutating_history(self):
        prior = [historical_month(month, student="示例学生 1234") for month in ("2026-01", "2026-03", "2026-05", "2026-07")]
        for month in prior:
            month["detail"][0]["adjusted"] = {"learning_effect_student": "historical-strict-rater"}
        original = copy.deepcopy(prior)
        adjusted = index.score_adjustments([current_rating(student="学生别名")], prior,
                                           [{"kind": "student", "alias": "学生别名", "canonical": "示例学生"}], "2026-09")
        self.assertEqual(3, len(adjusted[0]))
        self.assertEqual(original, prior)

    def test_strict_rater_continues_across_months_with_stored_raw_detail(self):
        prior = [historical_month(month, student="Zoe") for month in ("2026-01", "2026-03", "2026-05", "2026-07")]
        fours = "帮助较大，有一定提升,大部分时候能做到，整体良好,较好，能够调动我的学习兴趣"
        feedback = FEEDBACK.split("\n")[0] + f"\n2026-10-01 12:00:00,邓老师(地理),Zoe,学生本人,{fours}"
        for month, submission_month in (("2026-09", "2026-10"), ("2026-10", "2026-11"), ("2026-11", "2026-12")):
            with self.subTest(month=month):
                result = index.main({**BASE, "courseMonth": month, "scheduleCsv": SCHEDULE.replace("2026-09", month),
                                     "feedbackCsv": feedback.replace("2026-10", submission_month), "priorDetails": prior})
                self.assertTrue(result["ok"], result.get("error"))
                teacher = next(row for row in result["teachers"] if row["teacher"] == "邓老师(地理)")
                self.assertEqual(5.0, teacher["scores"]["learning_effect"])
                raw = result["detail"][0]
                self.assertEqual(4.0, raw["scores"]["learning_effect_student"])
                self.assertEqual("historical-strict-rater", raw["adjusted"]["learning_effect_student"])
                self.assertEqual({"streak": 0, "historical-strict-rater": 3}, result["stats"]["adjustedScores"])
                prior.append({"course_month": month, "detail": result["detail"]})

    def test_preferences_weighted_by_student_hours(self):
        schedule = SCHEDULE + "\n2026-09-04 10:00:00,Valentina Lin,王同学,1,IG数学,1v1,"
        great = "帮助非常大，进步明显,是的，始终如此，非常满意,非常出色，深深吸引我投入学习"
        both = '"高效紧凑型 — 知识点覆盖全面、推进迅速、稳扎稳打型 — 讲解细致充分、循序渐进"'
        feedback = "提交时间,老师姓名,学生姓名,身份,【学生】学习提升效果,【学生】责任心与服务态度,【学生】个人魅力,上课风格,教学节奏,课堂互动\n" + "\n".join(
            [
                f"2026-10-01 10:00:00,Valentina 林,方小舟,学生本人,{great},风趣幽默型 — 课堂氛围轻松活跃,{both},其他",
                f"2026-10-01 10:30:00,Valentina 林,方小舟,家长/监护人,{great},严谨专注型 — 讲解严密深入,,",
                # 同一身份第二份：keep=first 不算
                f"2026-10-02 10:00:00,Valentina 林,方小舟,学生本人,{great},严谨专注型 — 讲解严密深入,稳扎稳打型 — 讲解细致充分,",
                f"2026-10-01 11:00:00,Valentina 林,王同学,学生本人,{great},严谨专注型 — 讲解严密深入,稳扎稳打型 — 讲解细致充分,",
                # 课表里没有这对学生-老师：不计入
                f"2026-10-01 12:00:00,Valentina 林,路人,学生本人,{great},严谨专注型 — 讲解严密深入,,",
            ]
        )
        result = index.main({**BASE, "scheduleCsv": schedule, "feedbackCsv": feedback})
        self.assertTrue(result["ok"], result.get("error"))
        prefs = result["preferences"]["Valentina Lin"]
        # 方小舟 2 小时：学生 0、家长 1 → 0.5；王同学 1 小时：1
        self.assertEqual({"weighted": 2.0, "hours": 3.0, "responses": 3}, prefs["classStyle"])
        # 方小舟两边都选算 0.5
        self.assertEqual({"weighted": 2.0, "hours": 3.0, "responses": 2}, prefs["teachingPace"])
        self.assertNotIn("classroomInteraction", prefs)

    def test_month_without_feedback_reports_error(self):
        result = index.main({**BASE, "feedbackCsv": "提交时间,老师姓名,学生姓名,身份\n"})
        self.assertFalse(result["ok"])
        self.assertIn("没有数据", result["error"])


if __name__ == "__main__":
    unittest.main()
