# 云谷接口地图（task.yungu.org）

给 Hermes / workdash 用的云谷接口索引。分四块：

1. **鉴权与信封** —— 所有接口共用。
2. **课件数据路径** —— 学生可见的课件文件怎么取（本项目已接入）。
3. **全量接口目录** —— 主应用 1345 条（见 [yungu-api-catalog.md](./yungu-api-catalog.md)）
   与**云谷课堂 2.0 子应用**的 226 条（不在主目录里，见本文第 4 节）。
4. **页面地图** —— 每个页面实际触发哪些接口、返回什么数据（实测，见
   [yungu-page-map.md](./yungu-page-map.md)）。

配套的 MCP 工具：`yungu_courseware_list`、`yungu_courseware_download`、`yungu_api_get`
（以及既有的作业 / 课表 / 附件工具）。Hermes 技能见
`~/.hermes/skills/productivity/yungu-classroom/`。

---

## 1. 鉴权与信封

- 会话文件：`~/.yungu/session.json`，字段 `sessionId` / `baseUrl`（采集器写入，workdash 复用）。
- 请求头：`cookie: SESSION=<sessionId>; cookie-language=cn`。
- 响应信封（几乎所有 `/api/*`）：
  ```json
  { "ifLogin": true, "status": true, "code": 0, "message": "OK", "content": { ... } }
  ```
  失败时 `status:false` 且 `code/message` 说明原因；`code` 为 `1000` / `9001` 表示会话失效
  （`lib/yungu/client.js` 的 `SESSION_EXPIRED_CODES`）。
- 权限：接口按登录身份鉴权。**学生账号**调教师接口（`teacher/resource/*`、
  `courseResources*`、`getCourseElementLayout` 等）返回「用户无权限」。

---

## 2. 课件数据路径（学生可见文件）

学生的课程页是「课程 → 单元 → 课次 → 教学步骤 → 文件」这棵树，三个接口全是实测可用的
**读**接口（它们不在主目录里 —— 主目录只收主包字面量，见第 3 节）：

| 步骤 | 接口 | 说明 |
| --- | --- | --- |
| 课程 | `GET /api/my/currentCourses` | 学生在读课程，`content.data[]` 里取 `courseId` / `courseName` |
| 单元 | `GET /api/listUnitUnderCourseStudent?courseId=` | 学生可见单元 |
| 课次 / 课件 | `GET /api/student/unit/lessonTeachingSteps?unitId=` | 每个课次的教学步骤 |

课件文件在 `content[].teachingSteps.elementContent[].fileModelList[]`，每个元素带
`fileId` / `fileName` / `type`（`pdf` / `file` / `link` …）/ `url`（`/api/preview_file?id=`）/
`downloadUrl`（`/api/new_download_file?id=`）/ `publicUrl` / `previewImage`。

下载原件：

```
GET /api/new_download_file?id=<fileId>   →  302 到带签名的 OSS URL（跟随重定向）
```

> 同一个 `fileId` 可能在多个课次里被引用（老师复用同一份资料），取的时候按 `fileId` 去重。

workdash 已把它接成抓取来源 **`yungu-courseware`**：落到
`yungu/<课程>/课件/<fileId>-<文件名>`，并写一页 `yungu/<课程>/课件.md`，由定时抓取
（`lib/fetch/scheduler.js`，间隔见抓取设置）周期跑，写进 vault 后照常进 gbrain。
`lib/yungu/courseware.js` 是发现层，`lib/fetch/sources/yungu-courseware.js` 是落盘层。

---

## 3. 主应用接口目录（1345 条）

完整清单见 **[yungu-api-catalog.md](./yungu-api-catalog.md)**（由云谷前端 bundle 提取，按
功能域 → 模块分组，每条标了方法与 `⚠️写`）。

概要：

| 维度 | 分布 |
| --- | --- |
| 方法 | GET 899 · POST 368 · 未知 75 · PUT 3 |
| 读写 | 只读 964 · 写 381 |
| 服务前缀 | `/api/` 最多，其次 `/calendar/api`、`/evaluation/api`、`/course/api`、`/leave/api` |
| 功能域 | 课程与教学 244 · 评价与素养成绩 236 · 家校与反馈 147 · 学生行为与德育 140 · 任务与作业 138 · 升学与招生 99 · 用户与权限 67 · … |

### 目录已知的两个缺口

1. **动态拼接的路径抓不到**。例如学生侧的 `/api/student/getAchievementDetail` 就是实测存在但
   目录里没有。第 2 节的三个课件接口也是这一类。
2. **独立子应用不在内**。云谷课堂 2.0（学生课程页那个 iframe）是完全独立的前端，它调的
   `/api/courseware/*`、`/api/materials`、`/api/v2/assignment-library` 等都不在 1345 条里——
   见下一节。

---

## 4. 云谷课堂 2.0 子应用（不在主目录内）

学生课程页 `/yungu` 里的「课堂」是一段 iframe：`/classroom/student/course`，前端资源在
`https://cdn-assets.yungu.org/classroom/<version>/`（如 `1.5.26`）。它对 `task.yungu.org` 发的
请求与主应用同源（同样带 `SESSION` cookie），但路径既不在主目录，也没有单独文档。下面是从该
子应用 bundle 提取并清洗后的 226 条（`${...}` 模板拼接、`:x}` 残余已剥离，`:x` 表示路径参数）。

**对课件/资料最有用的几条：**

| 接口 | 方法 | 用途 |
| --- | --- | --- |
| `/api/courseware/library/list` | POST | 课件库列表（含 AI 智能体、板书、学案等，条目远多于教学步骤里的文件） |
| `/api/materials` | GET | 素材列表 |
| `/api/fileContent/list` | GET | 画板/录屏文件内容列表 |
| `/api/v2/assignment-library` | GET | 作业库 |
| `/api/courseware/worksheet/file-link` · `/reference` | GET | 学案文件链接 / 引用 |
| `/api/sts/token` | GET | 上传 OSS 的临时凭证（写场景用） |

### 全量（226 条）

> 未标注 `⚠️写` 的也未必都只读；写判定以 [yungu-api-catalog.md](./yungu-api-catalog.md) 的
> 口径与 `lib/yungu/apiAccess.js` 的拒绝规则为准。

#### 课程 / 单元 / 课次（`/api` 无二级前缀）

```
/api/all/course
/api/all/course/grades
/api/bind/:x/
/api/bind/lesson/group            ⚠️写
/api/bind/lesson/teacher          ⚠️写
/api/chapter/getClassify
/api/chapter/showAllChapter
/api/check/lesson/type
/api/copy/unit                    ⚠️写
/api/copyLesson                   ⚠️写
/api/copyLesson/course            ⚠️写
/api/copyLesson/unit              ⚠️写
/api/copyUnit                     ⚠️写
/api/course
/api/course/getClassDate
/api/course/setClassDate          ⚠️写
/api/createNewPublish             ⚠️写
/api/createNewTask                ⚠️写
/api/deleteTask                   ⚠️写
/api/deleteTaskPublish            ⚠️写
/api/deletedActivity
/api/deletedCommentary
/api/deletedUnit
/api/insertActivity               ⚠️写
/api/insertUnit                   ⚠️写
/api/moveLesson                   ⚠️写
/api/relieve/lesson/group         ⚠️写
/api/relieve/lesson/teacher       ⚠️写
/api/updateActivity               ⚠️写
/api/updateUnit                   ⚠️写
/api/updateUnitSort               ⚠️写
/api/unbind/:x/:x                 ⚠️写
/api/importUnitOrLesson           ⚠️写
/api/exportUnitOrLesson
/api/unit/lessonTeachingSteps      # 教师侧，学生 403
/api/unit/listGroup
/api/list/all/subject
/api/listYearAndSemester
/api/currentTimeToSemester
/api/listSchoolConfig
/api/stage/list
/api/quiz/list
```

#### 列表 / 详情 / 查询

```
/api/currentIdentity
/api/currentUser
/api/getActivity
/api/getActivity/teachingSteps
/api/getLessonDetail
/api/getCourseElementContentLayout
/api/getMixedPublishDetail
/api/getMixedPublishDetailByTeacher
/api/getTaskPublishDisplay
/api/getTaskTemplateDisplay
/api/getUnitStudent
/api/getUnitTeacher
/api/getStudentsBaseCourse
/api/getAllTeachers
/api/isCourseTeacher
/api/isDeletedActivity
/api/isDeletedUnit
/api/ifQualityLessonPermission
/api/list/lesson/teacher
/api/listActivityPreparationsByUnit
/api/listActivityUnderUnitTeacher
/api/listCourseLessonByTeacher
/api/listUnitPreparationsByCourse
/api/listUnitUnderCourseStudent       # ← 课件路径使用
/api/listUnitUnderCourseTeacher
/api/my/courses
/api/my/currentCourses               # ← 课件路径使用（主应用）
/api/new/getTaskResultList
/api/prepareLessons/getThemeByType
/api/question/knowledge/list
/api/question/newGrade/list
/api/question/subject/list
/api/record/screen/file/list
/api/student/unit/lessonTeachingSteps # ← 课件路径使用
/api/student/activity/visibility
/api/student/getAchievementDetail
/api/student/getAchievementDetail/comment
/api/student/getAchievementDetail/fileList
/api/task/evaluation/criterion/list
/api/task/getEvaluationItemListByCategoryId
/api/taskPublish/findDescriptionListByIndicatorId
/api/taskPublish/getIndicatorTreeByTaskId
/api/teach/get/indicator/treeV2
/api/teach/getGradeListByCourseId
/api/teacher/listUnitUnderPageHome
/api/teacher/resource/type/list
/api/team/listTeamByCourseId
/api/team/members
/api/user/relation/courseApplicability
/api/user/relation/lessonDetail
/api/fileContent/list
/api/materials
```

#### 教学步骤 / 学习状态（`/api/learn`）

```
/api/learn/batchSave/teachingSteps     ⚠️写
/api/learn/save/teachingSteps          ⚠️写
/api/learn/check/copy/lesson
/api/learn/copy/resource               ⚠️写
/api/learn/deleteLearnListResource     ⚠️写
/api/learn/listLearnListSort
/api/learn/taskResult/forcedLock       ⚠️写
/api/learn/taskResult/releaseLock      ⚠️写
/api/learn/teachingSteps/checkLock
/api/learn/teachingSteps/file/sort     ⚠️写
/api/learn/teachingSteps/forcedBatchLock   ⚠️写
/api/learn/teachingSteps/getBatchLock
/api/learn/teachingSteps/getLock
/api/learn/teachingSteps/move          ⚠️写
/api/learn/teachingSteps/releaseBatchLock  ⚠️写
/api/learn/updateExpectTime            ⚠️写
```

#### 元素结果锁（`/api/elementResult`）

```
/api/elementResult/add                 ⚠️写
/api/elementResult/forcedLock          ⚠️写
/api/elementResult/getLock
/api/elementResult/releaseLock         ⚠️写
```

#### 课次 / 教学反思（`/api/lesson`）

```
/api/lesson/learningSteps/detail
/api/lesson/listCourseLesson
/api/lesson/operationPermissions
/api/lesson/addReflectionOrRecord      ⚠️写
/api/lesson/deleteReflectionOrRecord   ⚠️写
/api/lesson/getReflectionOrRecordByLessonId
/api/lesson/getTeachingReflectionOrRecord
/api/lesson/lectureRecordAndTeachingReflection
/api/lesson/teachingReflectionList
/api/lesson/updateLessonResourceClassify   ⚠️写
/api/lesson/updateReflectionOrRecord   ⚠️写
```

#### 课件库 / 智能体（`/api/courseware`）

```
/api/courseware/library/list
/api/courseware/library/teaching-tools/config
/api/courseware/library/teaching-tools/:x/deliveries/resolve
/api/courseware/library/teaching-tools/:x/instances/:x/copy   ⚠️写
/api/courseware/library/favorite/update    ⚠️写
/api/courseware/library/recent/mark        ⚠️写
/api/courseware/ppt-import/tasks
/api/courseware/ppt-import/tasks/:x/retry  ⚠️写
/api/courseware/ppt-import/tasks/active
/api/courseware/worksheet/file-link
/api/courseware/worksheet/reference
/api/courseware/worksheet/fork            ⚠️写
/api/courseware/resource/copy             ⚠️写
```

#### 作业库 / 学案（`/api/v2`）

```
/api/v2/assignment-library
/api/v2/assignment-library/:x/versions/:x/lesson-tasks
/api/v2/assignment-publications/
/api/v2/assignment-publications/lesson-tasks/
/api/v2/assignments/
/api/v2/lesson-practice/lesson-tasks/
/api/v2/lesson-practice/lesson-tasks/:x/publication-preflight
/api/v2/lesson-practice/lesson-tasks/:x/publications
/api/v2/lesson-practice/lesson-tasks/:x/publications/
/api/v2/quiz-questions/
```

#### 文件 / 上传（`/api/upload*`、`/api/file*`）

```
/api/file/updateFileName               ⚠️写
/api/fileContent/list
/api/preview_file                      # 在线预览（浏览器可直接打开）
/api/uploadFile                        ⚠️写
/api/upload_file/new                   ⚠️写
/api/upload_file/url                   ⚠️写
/api/upload_file/copy                  ⚠️写
/api/upload_file/fileContent/copy      ⚠️写
/api/upload_link                       ⚠️写
/api/upload_onlineDocument             ⚠️写
/api/update_onlineDocument             ⚠️写
/api/updateFile                        ⚠️写
/api/updateFileRead                    ⚠️写
/api/sts/token
```

#### 评价 / AI 反馈 / 问卷

```
# AI 批改（/api/taskAiFeedback）
/api/taskAiFeedback/examples/deleted        ⚠️写
/api/taskAiFeedback/examples/save           ⚠️写
/api/taskAiFeedback/progress
/api/taskAiFeedback/regenerate              ⚠️写
/api/taskAiFeedback/result/get
/api/taskAiFeedback/scheme/get
/api/taskAiFeedback/scheme/save             ⚠️写
/api/taskAiFeedback/scheme/groupAnalysis/get
/api/taskAiFeedback/scheme/groupAnalysis/save          ⚠️写
/api/taskAiFeedback/scheme/groupAnalysis/polishPrompt  ⚠️写
/api/taskAiFeedback/scheme/polishInstruction/stream    ⚠️写
/api/taskAiFeedback/trial                   ⚠️写

# 素养成绩 / 评价（/evaluation/api）
/evaluation/api/evaluation/getTemplateByCourseIdAndSemesterId
/evaluation/api/evaluation/scheme/ifParentIndicator
/evaluation/api/getLockScoreTemplate
/evaluation/api/indicator/findIndicatorTreeByBizTypeCode
/evaluation/api/indicator/listDescriptionByIndicatorIdAndTypeCode
/evaluation/api/indicator/listIndicatorTreeByTypeCodeAndCourseId
/evaluation/api/indicator/listItemDescriptionByIndicatorIdAndTypeCode

# 问卷（/api/survey）
/api/survey/analysis/result
/api/survey/analysis/scheme/get
/api/survey/analysis/scheme/save            ⚠️写
/api/survey/analysis/scheme/polish          ⚠️写
/api/survey/analysis/trigger                ⚠️写
/api/survey/collection/open                 ⚠️写
/api/survey/collection/stop                 ⚠️写
/api/survey/collection/result
/api/survey/collection/status
/api/survey/definition/copy                 ⚠️写
/api/survey/definition/respondents
/api/survey/definition/state
/api/survey/insight/analysis/
/api/survey/insight/result
/api/survey/realtime/definition-context
/api/survey/realtime/view-context
/api/survey/response/preview/detail
/api/survey/response/submit                 ⚠️写
/api/survey/task/view-context
```

#### 互动 / 消息 / 其他

```
/api/messageCenter/
/api/messageCenter/count
/api/messageCenter/pageAll
/api/messageCenter/v2/page
/api/messageCenter/read                  ⚠️写
/api/messageCenter/readAll               ⚠️写
/message/api/messageCenter/
/message/api/messageCenter/v2/page

/api/saveZan                             ⚠️写
/api/cancelZan                           ⚠️写
/api/new/cancelPraise                    ⚠️写
/api/saveCommentary                      ⚠️写
/api/html-editor/edit-html               ⚠️写
/api/html-editor/edit-selected-text      ⚠️写
/api/target/update                       ⚠️写
/api/teach/bind/indicator                ⚠️写
/api/users/taskPublish/status
/api/student/submitAchievementForDrafts  ⚠️写
/api/student/clearAchievementDrafts      ⚠️写
/api/submitAchievementSendMessage        ⚠️写
/api/updateAchievementAndSendMessage     ⚠️写
/api/capture/selectEvaluationCategoryByExample

/agent-max/api/assistants/
/agent-max/api/pagelab/tools/
```

---

## 4.5 课堂 2.0 里没抓到的（已知缺口）

- `/classroom/student/course` 只是**入口**；课程列表用的其实是主应用的
  `/api/listUnitUnderCourseStudent`，不是独立的课堂接口。
- 课件库 `/api/courseware/library/list` 是 POST，返回的多数条目是 AI 智能体 / 板书 / 学案，
  **不等于**「教学步骤里学生可见的文件」；要学生真正能看到的课件，走第 2 节那棵树。
- 子应用版本号会变（`1.5.26` → …）；重新提取时到
  `https://cdn-assets.yungu.org/classroom/` 下取最新目录再扫 bundle。

---

## 5. 已接入 workdash 的接口

| MCP 工具 | 打到哪些接口 | 读写 |
| --- | --- | --- |
| `yungu_courseware_list` | `/api/my/currentCourses`、`/api/listUnitUnderCourseStudent`、`/api/student/unit/lessonTeachingSteps` | 只读 |
| `yungu_courseware_download` | 上面三个 + `/api/new_download_file?id=`（落进 vault） | 写本地 |
| `yungu_api_get` | 任意在读接口（见第 6 节的拒绝规则） | 只读 |
| （既有）`yungu_list_tasks` / `yungu_get_task_context` / `yungu_read_attachment` / `yungu_get_submission` | 作业快照 + `/api/getTaskResult` + 附件 | 只读 |
| （既有）`yungu_get_schedule` / `yungu_get_now` / `yungu_get_status` | 采集器快照（课表 / 作业 / 消息） | 只读 |
| （既有）`yungu_submit_prepare` | 生成待确认提交（真正提交需页面确认） | 闸门 |

抓取来源 `yungu-courseware` 与 `yungu_courseware_download` 共用同一条
`lib/fetch/store.js` 写入 → 索引 → gbrain 同步链。

---

## 6. 写接口与安全

`yungu_api_get` 只发 GET，并拒绝写接口。云谷不少写操作**用 GET 实现**（如
`/api/deleteTask`、`/api/updateUnit`、`/api/course/setClassDate`、`/api/endTaskPublish`），
所以光限方法不够 —— 拒绝规则见 `lib/yungu/apiAccess.js`：按路径末段是否以写动词
（`delete/create/update/set/add/remove/submit/upload/save/copy/move/…`）开头，外加已知写接口
黑名单（如 `/api/messageCenter/read`）。

要写云谷，走页面人工操作，或（日历/钉钉/笔记等）走 `workdash_action_prepare` 待确认闸门。
本仓库不提供任何直接改云谷系统的工具。

---

## 7. 页面 ↔ 接口 ↔ 数据（实测）

「云谷有哪些页面、每个页面触发哪些接口、各自返回什么数据」见
**[yungu-page-map.md](./yungu-page-map.md)**。要点：

- 页面名取自应用自身的 `roleConfig` 导航配置（学习 / 任务 / 日程 / 目标 / 记录 /
  综合评价 / 未来规划 / 评估练习 / 工具箱），不是猜的。
- 云谷不是单一站点：`task.yungu.org` 之外还有 `evaluation` / `profile` / `ai` /
  `smart-scheduling` / `newphoto` / `library` / `leave` 等子域，以及钉钉宜搭表单。
- 本表（本文件）是**接口清单**口径；`yungu-page-map.md` 是**页面实测**口径，
  两者互补。机器可读版见 `docs/yungu-page-map.json`。
