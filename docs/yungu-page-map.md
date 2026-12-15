# 云谷 · 页面 ↔ 接口 ↔ 数据 对照表

> 目的：让「抓云谷」有据可依 —— **哪个页面、触发哪些接口、各自返回什么数据**。
> 与 [yungu-api-map.md](./yungu-api-map.md)（按数据路径讲课件）和
> [yungu-api-catalog.md](./yungu-api-catalog.md)（从 bundle 提的全量接口清单）互补：
> 那两份是「接口清单」，这份是**页面实测口径**。

## 0. 怎么读 / 可信度

- **方法**：用学生账号（学生账号 / `20XXXXXXXX`）在真实站点上用 Playwright 逐页浏览，
  记录每个页面实际发出的 XHR/fetch、以及响应信封里 `content` 的字段形状。
  页面名取自应用自身的 `roleConfig` 导航配置（见第 2 节），不是猜的。
- **可信度分级**：
  - 「实测」= 本表里的行，都是这次真实会话里观测到的（含 `?query` 与返回字段）。
  - 「目录」= 只在 bundle 静态清单里出现、本次没走到（第 6、7 节给出指向）。
- **口径**：本表按页面组织。同一接口可能出现在多个页面（如 `/api/currentUser`、
  `/calendar/api/newBehaviorRecord/...`），第 4 节给了**接口 → 页面**的反查。
- **身份边界**：这是**学生身份**的地图。教师/管理员路由（听评课创建、行为基础设置、
  升学设置等）对学生会 404 或返回「用户无权限」；本表照样列出它们，但标注了来源。
- **静态资源版本**：本次观测时主应用 bundle 为
  `https://cdn-assets.yungu.org/task/20261015134419/index.js`（单文件 6.6MB，
  ~1241 个 `/api` 字面量、107 条具名路由）。云谷会替换构建号，路径与接口会变，
  但页面结构与接口语义相对稳定。

---

## 1. 站点拓扑（云谷不是一个站点，是一组子应用）

主入口 `task.yungu.org` 是学生端 PC 应用；「工具箱」和「学习」会把用户带到**别的域名**。
抓全云谷 = 要认下这一张拓扑表。

| 域名 / 入口 | 角色 | 说明 | 本次是否抓到接口 |
| --- | --- | --- | --- |
| `task.yungu.org` | 主应用（学生端 SPA） | 学习/任务/日程/目标/记录/综合评价/未来规划/评估练习/工具箱的壳 | ✅ 240 条 |
| `task.yungu.org/classroom/*` | 云谷课堂 2.0（同源 iframe 子应用） | 学生「学习」页里真正的课堂；独立前端，接口同源 | ✅（与主应用同源） |
| `task.yungu.org/ap/` | AP 考试报名 | 独立子路径 | ➖ 未捕获 JSON |
| `evaluation.yungu.org` | 评价中心（荣誉 / 素养 / 成长画像 / 成绩单） | 工具箱「荣誉」、综合评价多个 tab 的底座 | ✅ 20 条 |
| `profile.yungu.org` | 校内外活动 | 工具箱「校内外活动」 | ✅ 6 条 |
| `ai.yungu.org` | 互动抢答 | 工具箱「互动抢答」；经 `/agent-max/api/saas-proxy/` 代理 `task.yungu.org/api/*` | ✅ 2 条 |
| `smart-scheduling.yungu.org` | 我的选课 | 工具箱「我的选课」底座 | ✅ 3 条 |
| `newphoto.yungu.org` | 相册 | 工具箱「相册」底座 | ✅ 4 条 |
| `library.yungu.org` | 学习中心 | 工具箱「学习中心」 | ➖ 服务端渲染，无 JSON 接口 |
| `leave.yungu.org` | 请假 | 主应用请假流程的回调 | ✅ 1 条（`/api/alarm`） |
| `px.effirst.com` | 成长画像（第三方） | 综合评价·成长画像内嵌；只观测到埋点/jssdk | ➖ 三方 |
| `login.yungu.org` | CAS 单点登录 | 各子应用共用登录 | ➖ SSO |
| `aliwork.com`（钉钉宜搭） | 学生卡挂失 / 证明开具 | 工具箱两个表单走钉钉宜搭 | ➖ 站外 |

> 子应用之间靠 `login.yungu.org` 的 CAS 单点 + `SESSION` cookie 打通；
> 同一浏览器会话下 `evaluation/profile/...` 与 `task.yungu.org` 共用登录态。

---

## 2. 官方导航地图（`roleConfig`，学生身份）

首页 HTML 内联了 `roleConfig`，是应用自己声明的页面树（图标、`pcLink`、pad 原生入口都在里面），
也就是「云谷有哪些页面」的权威答案：

```
- 学习            Classroom      → /student/course        （渲染云谷课堂 2.0）
- 任务            Assignment     → /task
    - 我的任务    → /task
    - 任务日历    → /taskCalendar
    - 任务统计    → /taskDetail
- 日程            Calendar       → /calendar
    - 我的日程    → /calendar
- 目标            Goal           → /studentTargetDetail
- 记录            Portfolio      → /archives
- 综合评价        Assessment     → /studentTemplate
    - 学业进展    → /studentCourse
    - 学生行为    → /studentTemplate
    - 成长画像    → /stage
    - 素养进展    → /literacy
    - 素养答辩    → /defense
    - 素养成绩单  → /literacyReportCardOfStudent
- 未来规划        Future Plan    → /furtherEducationPlanning/shortlists
    - 目标学校    → /furtherEducationPlanning/shortlists
    - 沟通记录    → /furtherEducationPlanning/communication/communicationRecords
    - 语言标化    → /furtherEducationPlanning/preparation/testing?standardizedTestCategory=language
    - 学术大考    → /furtherEducationPlanning/preparation/testing?standardizedTestCategory=academic
    - 申请文书    → /furtherEducationPlanning/preparation/essays
    - 大学库      → /furtherEducationPlanning/universities/universities
- 评估练习        Tests          → /testStudents
    - 错题集      → /mistakesCollection
- 工具箱          Tools          → /treasureChest
    - 荣誉        → https://evaluation.yungu.org/#/activityParentSide
    - 校内外活动  → https://profile.yungu.org/activity/#/activityV2
    - 互动抢答    → https://ai.yungu.org/quiz-game/quiz
    - 我的选课    → https://task.yungu.org/#/courseSelection
    - 学习中心    → http://library.yungu.org/
    - 相册        → https://task.yungu.org/#/photo
    - 学生卡挂失  → https://www.aliwork.com/...（钉钉宜搭）
    - 证明开具    → https://www.aliwork.com/...（钉钉宜搭）
    - AP 考试报名 → https://task.yungu.org/ap/
```

> 这份 `roleConfig` 是**当前登录身份**（学生）的。若有教师/家长身份，应用会下发另一份
> `roleConfig`，页面树不同（例如教师端有听评课、行为管理入口）。

---


---

## 3. 页面地图（页面 → 接口 → 数据）

下面每个小节：**页面**（导航名 + 路由/URL）→ 该页实测触发的**接口**（方法、路径、关键 query）
→ **关键返回字段**（响应 `content` 的字段形状）。`?query` 只列出现过的参数，不一定全。

> 每个页面开头都会调的公共壳接口（`/api/currentUser`、`/api/appValueConfig`、
> `/api/messageCenter/count`、`/api/analytics`、`/api/schoolYear`、`/api/listYearAndSemester`
> 等）只在「A. 全局框架」里列一次，各页不再重复；`/api/analytics` 是埋点，已从表中略去。

## A. 全局框架


### 应用外壳 / 登录态

`#/（任意页加载时）` — 17 个接口

| 方法 | 接口 | 关键返回字段 |
| --- | --- | --- |
| GET | `/api/appValueConfig` `?key=pcParentStudentConfig` | {schoolIds,layoutSwitch,userIds} |
| GET | `/api/course/taskPublishs` `?courseId=1086&inCludeTaskStatus=0&pageNum=1&pageSize=50&schoolYearId=321&semesterId=491&sortType=1` | {pageSize,pageNum,total,data} |
| GET | `/api/currentUser` | {name,enName,avatar,userId,identify,identifies,currentIdentity,childrenInfoList,currentChildId,currentChildName,identityShowName,studentNo,phoneNumber,sex,email,grade,stage,reviewExamAnalysisPower,classEvaluationIsPower,… |
| GET | `/api/listUnitUnderCourseStudent` `?courseId=1086&semesterId=491` | [{id,semesterId,courseId,name,ename,startTime,endTime,startTimeStamp,endTimeStamp,status,orgId,studentVisible,activityResponseList,targetDTOList,indicatorTreeResponses,teacherResourceShowModels,elementContentResponseList… |
| GET | `/api/listYearAndSemester` | [{id,yearId,schName,schEname,semId,semName,semEname,semesterType,ifCurrentSemester,ifHistorySemester,eduGroupCompanyId,schoolId,startTime,endTime}] |
| GET | `/api/messageCenter/count` | {totalRead,unreadTotal} |
| GET | `/api/my/classroom/courses` `?schoolYearId=321&semesterId=491&withNoticeStatus=true` | {pageSize,pageNum,total,data} |
| GET | `/api/schoolYear` | [{schoolYearId,schoolYear,schoolYearName,schoolYearEnglishName,ifCurrentSchoolYear,semesterList,current}] |
| GET | `/calendar/api/behaviorRecord/aiAssistant/enabled` | boolean |
| GET | `/calendar/api/behaviorRecord/getUserSubject` `?stage=4` | [{id,name,enName,code,status,disable,sortNo,remark,eduGroupCompanyId,schoolId,relatedcCoursesNumber,keyWord,pageSize,pageNum,color,icon,stageIds,stageIdsString,ratioCalculate,chapterEnable,knowledgeEnable,teachingMateria… |
| GET | `/calendar/api/newBehaviorRecord/behavior/grade` | [{stage,stageName,stageEnName,behaviorManagement,gradeList,groupList}] |
| GET | `/calendar/api/newBehaviorRecord/behavior/permission` `?stage=4` | {stage,behavior} |
| GET | `/calendar/api/newBehaviorRecord/checkConfigPermission` | boolean |
| GET | `/calendar/api/newBehaviorRecord/checkStageConfigPermission` `?stage=4` | {behaviorManagement,punishment,showReviewEntry,showStudentRecordApproval,showCarbonCopy,studentScoreList,studentReportViewMyTutor,descRow,showCreator,defaultHierarchyView,warningManagement,canSeeManualWarningButton,detai… |
| GET | `/calendar/api/newBehaviorRecord/listBehavior` `?module=3&stage=4` | [] |
| POST | `/calendar/api/newBehaviorRecord/write/group` | [{groupId,groupName,groupEnName,gradeId,gradeName,gradeEnName,stuGroupSort,myClass,chiefTutorClass}] |
| POST | `/message/api/messageCenter/v2/page` | {pageSize,pageNum,total,data} |

### 消息通知

`#/station/notice` — 2 个接口

| 方法 | 接口 | 关键返回字段 |
| --- | --- | --- |
| GET | `/api/messageCenter/count` | {totalRead,unreadTotal} |
| POST | `/message/api/messageCenter/v2/page` | {pageSize,pageNum,total,data} |

## B. 学习 / 云谷课堂 2.0


### 我的课程（学习首页）

`#/student/course → /classroom/student/course` — 4 个接口

| 方法 | 接口 | 关键返回字段 |
| --- | --- | --- |
| GET | `/api/appValueConfig` `?key=pcParentStudentConfig` | {schoolIds,layoutSwitch,userIds} |
| GET | `/api/currentIdentity` |  |
| GET | `/api/currentUser` | {name,enName,avatar,userId,identify,identifies,currentIdentity,childrenInfoList,currentChildId,currentChildName,identityShowName,studentNo,phoneNumber,sex,email,grade,stage,reviewExamAnalysisPower,classEvaluationIsPower,… |
| GET | `/api/messageCenter/count` | {totalRead,unreadTotal} |

### 历史课程

`#/historyCourse` — 3 个接口

| 方法 | 接口 | 关键返回字段 |
| --- | --- | --- |
| GET | `/api/getSemesterByYearId` `?yearId=321` | [{id,yearId,schName,schEname,semId,semName,semEname,semesterType,ifCurrentSemester,ifHistorySemester,eduGroupCompanyId,schoolId,startTime,endTime}] |
| GET | `/api/my/courses` `?ifQueryHistory=true&schoolYearId=321&pageNum=1&pageSize=12` | {pageSize,pageNum,total,data} |
| GET | `/api/schoolYear` | [{schoolYearId,schoolYear,schoolYearName,schoolYearEnglishName,ifCurrentSchoolYear,semesterList,current}] |

### 课程详情

`#/attendCourseDetail` — 3 个接口

| 方法 | 接口 | 关键返回字段 |
| --- | --- | --- |
| GET | `/api/appValueConfig` `?key=pcParentStudentConfig` | {schoolIds,layoutSwitch,userIds} |
| GET | `/api/currentUser` | {name,enName,avatar,userId,identify,identifies,currentIdentity,childrenInfoList,currentChildId,currentChildName,identityShowName,studentNo,phoneNumber,sex,email,grade,stage,reviewExamAnalysisPower,classEvaluationIsPower,… |
| GET | `/api/messageCenter/count` | {totalRead,unreadTotal} |

### 云谷课堂 2.0 课程页

`/classroom/student/course` — 5 个接口

| 方法 | 接口 | 关键返回字段 |
| --- | --- | --- |
| GET | `/api/course/taskPublishs` `?courseId=1086&inCludeTaskStatus=0&pageNum=1&pageSize=50&schoolYearId=321&semesterId=491&sortType=1` | {pageSize,pageNum,total,data} |
| GET | `/api/listUnitUnderCourseStudent` `?courseId=1086&semesterId=491` | [{id,semesterId,courseId,name,ename,startTime,endTime,startTimeStamp,endTimeStamp,status,orgId,studentVisible,activityResponseList,targetDTOList,indicatorTreeResponses,teacherResourceShowModels,elementContentResponseList… |
| GET | `/api/my/classroom/courses` `?schoolYearId=321&semesterId=491&withNoticeStatus=true` | {pageSize,pageNum,total,data} |
| GET | `/api/schoolYear` | [{schoolYearId,schoolYear,schoolYearName,schoolYearEnglishName,ifCurrentSchoolYear,semesterList,current}] |
| POST | `/message/api/messageCenter/v2/page` | {pageSize,pageNum,total,data} |

### 云谷课堂 2.0 · 进入课次

`/classroom/studentClassMode?activityId=&unitId=` — 13 个接口

| 方法 | 接口 | 关键返回字段 |
| --- | --- | --- |
| GET | `/api/course/taskPublishs` `?courseId=1086&inCludeTaskStatus=0&pageNum=1&pageSize=50&schoolYearId=321&semesterId=491&sortType=1` | {pageSize,pageNum,total,data} |
| GET | `/api/currentUser` | {name,enName,avatar,userId,identify,identifies,currentIdentity,childrenInfoList,currentChildId,currentChildName,identityShowName,studentNo,phoneNumber,sex,email,grade,stage,reviewExamAnalysisPower,classEvaluationIsPower,… |
| GET | `/api/file/preview` `?previewId=10924054` |  |
| GET | `/api/getActivity` `?activityId=191679&type=3` | {id,unitId,name,studentVisible,startTime,startTimeStamp,endTime,endTimeStamp,teacherInfoResponses,coverFileUrl,editPermission,ename,groupInfoResponses,classHour,classHourRange,resourceCount,taskTotalCount,taskCompleteCou… |
| GET | `/api/getMixedPublishDetail` `?taskPublishId=89007` | {courseId,courseName,taskTitle,taskContent,taskDescription,useTime,sendTime,endTime,mainTeachers,fileList,taskDescribe,taskSatus,taskStatusId,taskPublishId,taskId,ifIsOpenTaskPublish,distributioType,doTaskStatusId,totalS… |
| GET | `/api/getUnitStudent` `?unitId=38175` | {id,semesterId,courseId,name,ename,startTime,endTime,startTimeStamp,endTimeStamp,status,orgId,studentVisible,activityResponseList,targetDTOList,indicatorTreeResponses,teacherResourceShowModels,elementContentResponseList,… |
| GET | `/api/listUnitUnderCourseStudent` `?courseId=1086&semesterId=491` | [{id,semesterId,courseId,name,ename,startTime,endTime,startTimeStamp,endTimeStamp,status,orgId,studentVisible,activityResponseList,targetDTOList,indicatorTreeResponses,teacherResourceShowModels,elementContentResponseList… |
| GET | `/api/my/classroom/courses` `?schoolYearId=321&semesterId=491&withNoticeStatus=true` | {pageSize,pageNum,total,data} |
| POST | `/api/new/getTaskResultList` | {pageSize,pageNum,total,data} |
| GET | `/api/student/activity/visibility` `?activityId=191679` | {openLessonStatus,learnCaseVisible} |
| POST | `/api/student/getAchievementDetail` | {taskPublishId,taskUserRelationId,achievementStatus,evaluationItemResultResponse,feedback,fileModelList,permissionsOperationalEdit,distributionType,scopes,aiFeedbackStudentVisible,textStatus,achievementUserResponse,share… |
| POST | `/api/student/getAchievementDetail/comment` | [] |
| POST | `/api/student/getAchievementDetail/fileList` | {taskPublishId,taskUserRelationId,achievementStatus,evaluationItemResultResponse,feedback,fileModelList,permissionsOperationalEdit,distributionType,scopes,aiFeedbackStudentVisible,textStatus,achievementUserResponse,share… |

### 云谷课堂 2.0 · 课次内（退出/计划）

`/classroom/studentClassMode（课次内）` — 9 个接口

| 方法 | 接口 | 关键返回字段 |
| --- | --- | --- |
| GET | `/api/course/taskPublishs` `?courseId=1086&inCludeTaskStatus=0&pageNum=1&pageSize=50&schoolYearId=321&semesterId=491&sortType=1` | {pageSize,pageNum,total,data} |
| GET | `/api/currentUser` | {name,enName,avatar,userId,identify,identifies,currentIdentity,childrenInfoList,currentChildId,currentChildName,identityShowName,studentNo,phoneNumber,sex,email,grade,stage,reviewExamAnalysisPower,classEvaluationIsPower,… |
| GET | `/api/getActivity` `?activityId=191679&type=3` | {id,unitId,name,studentVisible,startTime,startTimeStamp,endTime,endTimeStamp,teacherInfoResponses,coverFileUrl,editPermission,ename,groupInfoResponses,classHour,classHourRange,resourceCount,taskTotalCount,taskCompleteCou… |
| GET | `/api/listUnitUnderCourseStudent` `?courseId=1086&semesterId=491` | [{id,semesterId,courseId,name,ename,startTime,endTime,startTimeStamp,endTimeStamp,status,orgId,studentVisible,activityResponseList,targetDTOList,indicatorTreeResponses,teacherResourceShowModels,elementContentResponseList… |
| GET | `/api/listYearAndSemester` | [{id,yearId,schName,schEname,semId,semName,semEname,semesterType,ifCurrentSemester,ifHistorySemester,eduGroupCompanyId,schoolId,startTime,endTime}] |
| GET | `/api/my/classroom/courses` `?schoolYearId=321&semesterId=491&withNoticeStatus=true` | {pageSize,pageNum,total,data} |
| GET | `/api/schoolYear` | [{schoolYearId,schoolYear,schoolYearName,schoolYearEnglishName,ifCurrentSchoolYear,semesterList,current}] |
| GET | `/api/student/activity/visibility` `?activityId=191679` | {openLessonStatus,learnCaseVisible} |
| POST | `/message/api/messageCenter/v2/page` | {pageSize,pageNum,total,data} |

## C. 任务


### 我的任务

`#/task` — 9 个接口

| 方法 | 接口 | 关键返回字段 |
| --- | --- | --- |
| GET | `/api/appValueConfig` `?key=pcParentStudentConfig` | {schoolIds,layoutSwitch,userIds} |
| GET | `/api/course/listCoursesBySemId` `?semId=491` | [{courseId,courseName,courseEnName,coursePicture,subjectIcon,subjectColor,suitGradeName,suitGradeList,suitSujectList,schoolYearName,schoolYearId,sortNo,grade}] |
| GET | `/api/currentUser` | {name,enName,avatar,userId,identify,identifies,currentIdentity,childrenInfoList,currentChildId,currentChildName,identityShowName,studentNo,phoneNumber,sex,email,grade,stage,reviewExamAnalysisPower,classEvaluationIsPower,… |
| GET | `/api/getAllTasks` `?courseId=&includeContentLike=&inCludeTaskStatus=0&pageNum=1&pageSize=10&sortType=2` | {pageSize,pageNum,total,data} |
| GET | `/api/listYearAndSemester` | [{id,yearId,schName,schEname,semId,semName,semEname,semesterType,ifCurrentSemester,ifHistorySemester,eduGroupCompanyId,schoolId,startTime,endTime}] |
| GET | `/api/messageCenter/count` | {totalRead,unreadTotal} |
| GET | `/api/my/currentCourses` | {pageSize,pageNum,total,data} |
| GET | `/api/schoolYear` | [{schoolYearId,schoolYear,schoolYearName,schoolYearEnglishName,ifCurrentSchoolYear,semesterList,current}] |
| GET | `/api/taskPublish/getTaskCountForStudent` `?courseId=` | {todayCount,yesterdayCount,earlierCount,delayedCount,dueTodayCount,dueTomorrowCount,dueRecentlyCount,otherCount,dueUpdateCount,allDelayedCount,totalCount} |

### 任务统计

`#/taskDetail` — 33 个接口

| 方法 | 接口 | 关键返回字段 |
| --- | --- | --- |
| GET | `/api/board/getYearAndSemesterList` | [{semesterId,semesterName,semesterEnName,startTime,endTime,startTimeLong,endTimeLong,current,schoolYearId}] |
| GET | `/api/getTaskDataCount` `?studentId=100000000001&weekType=4&startTime=2026-07-20&endTime=2027-01-31` | {taskEveryDayCountList,taskSevenDayCountList} |
| GET | `/api/listYearAndSemester` | [{id,yearId,schName,schEname,semId,semName,semEname,semesterType,ifCurrentSemester,ifHistorySemester,eduGroupCompanyId,schoolId,startTime,endTime}] |
| GET | `/api/studentHomeworkCourseStatistics` `?studentId=100000000001&weekType=4&startTime=2026-07-20&endTime=2027-01-31` | {stuId,teamId,taskPublishId,businessDefinitionsubmitStatus,stuName,stuEName,groupName,courseId,courseName,stuAvatar,submitTime,avgTaskSubmissionRate,avgPunctualitySubmissionRate,taskSubmissionRate,punctualitySubmissionRa… |
| GET | `/api/studentHomeworkCourses` `?studentId=100000000001` | [{courseId,courseName,courseEnName}] |
| GET | `/api/studentInfoAndSubmissionRate` `?studentId=100000000001&weekType=4&startTime=2026-07-20&endTime=2027-01-31` | {stuId,stuName,stuAvatar,sex,studentNo,groupName,gradeName,tutorName,attendanceRate,taskSubmissionRate,teacherConfirmRate,punctualitySubmissionRate,unpaidTaskCount,redoTaskCount,overdueTaskCount,courseScore,totalScore,sc… |
| GET | `/api/taskRateSettings/resolve` `?studentId=100000000001` | {stage,taskSubmissionRate,punctualitySubmissionRate,teacherConfirmRate} |
| GET | `/api/taskSubmissionRateGroupByCourse` `?studentId=100000000001&weekType=4&startTime=2026-07-20&endTime=2027-01-31` | [{id,studentUserId,stage,semesterId,subjectId,courseId,courseName,courseEname,credit,difficultyFactor,status,attendanceRate,taskSubmissionRate,teacherConfirmRate,punctualitySubmissionRate,courseScore,courseScoreLevel,col… |
| GET | `/calendar/api/behaviorRecord/aiAssistant/enabled` | boolean |
| GET | `/calendar/api/behaviorRecord/getUserSubject` `?stage=4` | [{id,name,enName,code,status,disable,sortNo,remark,eduGroupCompanyId,schoolId,relatedcCoursesNumber,keyWord,pageSize,pageNum,color,icon,stageIds,stageIdsString,ratioCalculate,chapterEnable}] |
| GET | `/calendar/api/behaviorRecord/listSubjectByStage` `?stage=4` | [{id,name,enName,code,status,disable,sortNo,remark,eduGroupCompanyId,schoolId,relatedcCoursesNumber,keyWord,pageSize,pageNum,color,icon,stageIds,stageIdsString,ratioCalculate,chapterEnable}] |
| GET | `/calendar/api/behaviorSku/listSkuExchange` `?exchangeUserId=100000000001&status=&pageSize=999&pageNum=1&needBalance=true` | {count,cost,balance,pageNum,pageSize,total,recordList} |
| POST | `/calendar/api/exchange/count` | {studentId,studentName,groupId,groupName,chiefTutorId,chiefTutorName,revokeCount,recordConfigScore,recordConfigSubjectScore} |
| GET | `/calendar/api/newBehaviorRecord/behavior/calculation/list` `?stage=4` | [] |
| GET | `/calendar/api/newBehaviorRecord/behavior/grade` | [{stage,stageName,stageEnName,behaviorManagement,gradeList,groupList}] |
| GET | `/calendar/api/newBehaviorRecord/behavior/permission` `?stage=4` | {stage,behavior} |
| GET | `/calendar/api/newBehaviorRecord/checkConfigPermission` | boolean |
| GET | `/calendar/api/newBehaviorRecord/checkStageConfigPermission` `?stage=4` | {behaviorManagement,punishment,showReviewEntry,showStudentRecordApproval,showCarbonCopy,studentScoreList,studentReportViewMyTutor,descRow,showCreator,defaultHierarchyView,warningManagement,canSeeManualWarningButton,detai… |
| POST | `/calendar/api/newBehaviorRecord/earlyWarning/student/analysis` | {overview,levelDistribution,revokeCompare,revokeTrendChart,topWarnings} |
| GET | `/calendar/api/newBehaviorRecord/listBehavior` `?module=3&stage=4` | [] |
| GET | `/calendar/api/newBehaviorRecord/listBehaviorAllUseType` `?stage=4&filterEvaluator=false&includeRecordUsedBehavior=true&reportType=student&stuId=100000000001&gradeId=&startDay=2026-10-01&endDay=2026-10-31&scopeType=semester&semesterId=491` | [{id,key,name,enName,usageEntryCode,stageList,type,score,level,sort,usageType,mergeCalculation,baseScore,includeCalculation,scoreType,gradeIdList,icon,parentId,desc,enDesc}] |
| GET | `/calendar/api/newBehaviorRecord/listBehaviorTree` `?module=3&stage=4` | {header,data} |
| GET | `/calendar/api/newBehaviorRecord/listStudentBadge` `?studentId=100000000001&startDay=2026-10-01&endDay=2026-10-31` | {userId,userName,userEnName,avatar,unionId,groupId,groupName,groupEnName,unlockedQuantity,lockedQuantity,modelList} |
| POST | `/calendar/api/newBehaviorRecord/write/group` | [{groupId,groupName,groupEnName,gradeId,gradeName,gradeEnName,stuGroupSort,myClass,chiefTutorClass}] |
| GET | `/calendar/api/rank/getSchoolConfig` `?stage=4` | {id,behaviorManagement,stage,module,studentBaseScore,studentRankScore,groupBaseScore,groupRankScore,collegeBaseScore,readScope,writeScope,selectBehaviorConfigMode,showCollegeReport,showDormReport,adminOperatePermissions,… |
| POST | `/calendar/api/statistics/allStu/behavior` | {pageSize,pageNum,total,data,dynamicFiltersSupported} |
| POST | `/calendar/api/statistics/behaviorSummary/indicator/detail/batch` | {overall:755:0,overall:756:1,overall:757:2,overall:758:3,overall:759:4,overall:760:5} |
| POST | `/calendar/api/statistics/distributionChartDetails/activeBehavior` | {behaviorBoardRankModel,behaviorRadarChartModel} |
| POST | `/calendar/api/statistics/distributionChartDetails/radar` | {behaviorBoardRankModel,behaviorRadarChartModel} |
| GET | `/calendar/api/statistics/getTime` `?queryType=0` | {startTime,endTime} |
| GET | `/calendar/api/statistics/stu/detail` `?queryType=2&startTime=2026-10-01&endTime=2026-10-31&stuId=100000000001` | [{id,name,enName,unionId,avatar,groupNum,stuGroupName,stuGroupEnName,groupId,gradeId,sort,rank,lastRank,statisticsType,score,studentScoreModelList,earlyWarningCountDTO,baseScore,positiveScore,negativeScore}] |
| GET | `/calendar/api/statistics/stu/tutor` `?stuId=100000000001` | [{id,name,enName,unionId,sort,score,stage}] |
| POST | `/calendar/api/studentManagement/studentSearch` | [{unionId,userId,studentName,studentEnName,groupName,groupId,groupEnName,gradeId,gradeName,gradeEnName,stuNo,number,stage,stageName,stageEnName,avatar,studentFace,chiefTutorList,tutorList,room}] |

### 任务日历

`#/taskCalendar` — 1 个接口

| 方法 | 接口 | 关键返回字段 |
| --- | --- | --- |
| GET | `/api/taskPublish/taskCalendar` `?doTaskStatusId%5B0%5D=1&doTaskStatusId%5B1%5D=2&doTaskStatusId%5B2%5D=3&doTaskStatusId%5B3%5D=4&startTime=2026-10-12%2000%3A00%3A00&endTime=2026-10-18%2023%3A59%3A59` | [{courseName,taskList}] |

## D. 日程


### 我的日程

`#/calendar` — 2 个接口

| 方法 | 接口 | 关键返回字段 |
| --- | --- | --- |
| POST | `/calendar/api/current/user` | {name,avatar,userId,identify,identifies,currentIdentity,currentChildId,currentChildName,identityShowName,studentNo,phoneNumber,stage,campusNum,eduGroupCompanyId,schoolId,schoolOutPutModel} |
| GET | `/calendar/api/personal/schdedule/templateForPc` `?weekNumber=1&queryStartTime=1791734400000&queryEndTime=1792339199999` |  |

### 校历

`#/schoolcalendar` — 10 个接口

| 方法 | 接口 | 关键返回字段 |
| --- | --- | --- |
| GET | `/api/preview_file` `?id=10793782` |  |
| POST | `/calendar/api/current/user` | {name,avatar,userId,identify,identifies,currentIdentity,currentChildId,currentChildName,identityShowName,studentNo,phoneNumber,stage,campusNum,eduGroupCompanyId,schoolId,schoolOutPutModel} |
| GET | `/calendar/api/teaching/allStageGrade` | [{id,stageName,stageEname,stage,grades}] |
| GET | `/course/api/listAllOrgTeachers` | [{avatar,enName,id,name,orgFlag,spelling}] |
| GET | `/course/api/schoolCalendar/calendarCard/show` | {cardList,targetModelVersion,type,version} |
| GET | `/course/api/schoolCalendar/checkPermission` `?cardId=8e6e25ef-d7aa-48d9-a3d0-8c24e7ba1cc2&semesterId=491` | boolean |
| GET | `/course/api/schoolCalendar/showConfig` `?cardId=8e6e25ef-d7aa-48d9-a3d0-8c24e7ba1cc2&semesterId=491` | {configUuid,createTime,createUserId,deleted,eduGroupcompanyId,endMonth,id,language,managerUserIds,modifyTime,outSchoolPicUrl,picUrl,published,schoolId,semesterId,showType,startMonth,themeTypeModels} |
| GET | `/course/api/schoolCalendar/showDetail` `?cardId=8e6e25ef-d7aa-48d9-a3d0-8c24e7ba1cc2&semesterId=491` | [] |
| GET | `/course/api/selectBySchoolIdAllSemester` `?schoolId=1` | [{current,eduGroupCompanyId,ename,endTime,id,name,officialSemesterName,schoolId,schoolYearEname,schoolYearId,schoolYearName,semesterEndTime,semesterStartTime,startTime}] |
| GET | `/course/api/semesterWeekDetailList` `?schoolId=1&semesterId=491&stage=3` | [{eduGroupCompanyId,endDate,endTime,frequency,id,schoolId,schoolYearId,semesterId,stage,startDate,startTime,weekNumber}] |

## E. 目标


### 目标

`#/studentTargetDetail` — 8 个接口

| 方法 | 接口 | 关键返回字段 |
| --- | --- | --- |
| GET | `/evaluation/api/get/growthAimFeedback` `?growthAimId=925&studentId=100000000001` | null |
| GET | `/evaluation/api/get/growthAimList` `?growthAimId=925&studentId=100000000001` | {studentAimEditStatus,growthSettingListResponse,canSubmit} |
| GET | `/evaluation/api/get/studentInfo` `?semesterId=491&studentId=100000000001` | {studentUserId,studentNo,studentName,studentEName,userId,name,ename,userUUId,headPortrait,growthAimBeginDate,tutorHeadPortrait,teacherName,teacherCnName,teacherEnName,summaryTeacherId,summaryTeacherName,summaryTeacherCnN… |
| GET | `/evaluation/api/growthAim/aimList` `?studentId=100000000001&growthAimId=925` | [] |
| GET | `/evaluation/api/growthAim/allSemester` `?studentId=100000000001` | [{id,schoolYearId,name,ename,semesterId,semesterName,officialSemesterName,semesterAliasName,semesterEnName,semesterAliasEnName,ifCurrentSemester,stageList,growthAimId}] |
| GET | `/evaluation/api/growthAim/grade` | [{gradeId,grade,gradeName,gradeEname,groupInfoList}] |
| GET | `/evaluation/api/growthAim/selectFile` `?growthAimId=925&studentId=100000000001` | [] |
| GET | `/evaluation/api/schoolYear/semester` `?planType=1&studentId=100000000001` | [{id,name,ename,semesterResponseList}] |

## F. 记录（成长档案）


### 成长记录

`#/archives` — 14 个接口

| 方法 | 接口 | 关键返回字段 |
| --- | --- | --- |
| POST | `/api/achievement/result_wall` | {pageSize,pageNum,total,data} |
| GET | `/api/capture/findTreeView` `?indicatorName=` | [{id,name,description,remark,level,enable,treeViewResponseModels}] |
| GET | `/api/capture/getTypeWork` | [{typeWorkParentId,typeOfWorkId,typeWorkName,markTypeOfWork,typeWorkEname,label}] |
| GET | `/api/capture/selectAllRegularLabel` | [{id,createUser,createIdentity,indicatorId,labelName,labelEnName,deleted,remark,createTime,modifyTime,regularCount,eduGroupCompanyId,schoolId}] |
| GET | `/api/export/achievement/result/whiteList` | boolean |
| GET | `/api/get/openLessonList` `?queryType=&stage=&subjectId=&semesterId=491&limit=20&pageNo=1` | {data,total} |
| GET | `/api/growthRecord/semesterList` | [] |
| GET | `/api/openLesson/listLessonOpenClassification` | [{type,name,ename,sort}] |
| GET | `/api/openLesson/options` | {subjectInfo,stageInfo,semesterInfo} |
| GET | `/api/preview_file` `?id=11110163` |  |
| GET | `/api/schoolYear` | [{schoolYearId,schoolYear,schoolYearName,schoolYearEnglishName,ifCurrentSchoolYear,semesterList,current}] |
| GET | `/api/user/relation/acl` | {observe:evaluate:template:config,observe:analysis:admin:stage:permission,publish:quality:lesson,observe:evaluate:analysis:export,observe:evaluate:public:course:config,observe:evaluate:teacher:analysis} |
| GET | `/api/user/relation/checkPublishDiagnosticLessonPermission` | boolean |
| GET | `/api/user/relation/lessonSchoolConfig` | {subjectScope,subjectIds,developmentalNameEn,promptEn,developmentalNameCn,promptCn,diagnosticNameEn,diagnosticNameCn,enabled,defaultPublicCourseMode} |

### 成长记录 · PC 列表

`#/archives` — 13 个接口

| 方法 | 接口 | 关键返回字段 |
| --- | --- | --- |
| POST | `/api/achievement/result_wall` | {pageSize,pageNum,total,data} |
| GET | `/api/capture/findTreeView` `?indicatorName=` | [{id,name,description,remark,level,enable,treeViewResponseModels}] |
| GET | `/api/capture/getTypeWork` | [{typeWorkParentId,typeOfWorkId,typeWorkName,markTypeOfWork,typeWorkEname,label}] |
| GET | `/api/capture/selectAllRegularLabel` | [{id,createUser,createIdentity,indicatorId,labelName,labelEnName,deleted,remark,createTime,modifyTime,regularCount,eduGroupCompanyId,schoolId}] |
| GET | `/api/export/achievement/result/whiteList` | boolean |
| GET | `/api/getTutorSchoolConfig` |  |
| GET | `/api/growthRecord/semesterList` | [] |
| GET | `/api/home-school/new-version-gray` |  |
| GET | `/api/homeSchool/selectTemplateList` `?enrolmentStatus=false` |  |
| GET | `/api/ifTutorSchoolConfig` |  |
| GET | `/api/listYearAndSemester` | [{id,yearId,schName,schEname,semId,semName,semEname,semesterType,ifCurrentSemester,ifHistorySemester,eduGroupCompanyId,schoolId,startTime,endTime}] |
| GET | `/api/messageCenter/count` | {totalRead,unreadTotal} |
| GET | `/api/schoolYear` | [{schoolYearId,schoolYear,schoolYearName,schoolYearEnglishName,ifCurrentSchoolYear,semesterList,current}] |

### 成长记录 · 家长端列表

`#/archives（家长身份）` — 9 个接口

| 方法 | 接口 | 关键返回字段 |
| --- | --- | --- |
| POST | `/api/achievement/result_wall` | {pageSize,pageNum,total,data} |
| GET | `/api/capture/findTreeView` `?indicatorName=` | [{id,name,description,remark,level,enable,treeViewResponseModels}] |
| GET | `/api/capture/getTypeWork` | [{typeWorkParentId,typeOfWorkId,typeWorkName,markTypeOfWork,typeWorkEname,label}] |
| GET | `/api/capture/selectAllRegularLabel` | [{id,createUser,createIdentity,indicatorId,labelName,labelEnName,deleted,remark,createTime,modifyTime,regularCount,eduGroupCompanyId,schoolId}] |
| GET | `/api/export/achievement/result/whiteList` | boolean |
| GET | `/api/growthRecord/semesterList` | [] |
| GET | `/api/listYearAndSemester` | [{id,yearId,schName,schEname,semId,semName,semEname,semesterType,ifCurrentSemester,ifHistorySemester,eduGroupCompanyId,schoolId,startTime,endTime}] |
| GET | `/api/messageCenter/count` | {totalRead,unreadTotal} |
| GET | `/api/schoolYear` | [{schoolYearId,schoolYear,schoolYearName,schoolYearEnglishName,ifCurrentSchoolYear,semesterList,current}] |

### 成长记录 · 教师移动列表

`#/archives（教师身份）` — 5 个接口

| 方法 | 接口 | 关键返回字段 |
| --- | --- | --- |
| POST | `/api/achievement/result_wall` | {pageSize,pageNum,total,data} |
| GET | `/api/current/user/identity` |  |
| GET | `/api/get/user/orgSchool` |  |
| GET | `/api/getAllSchool` |  |
| GET | `/api/listYearAndSemester` | [{id,yearId,schName,schEname,semId,semName,semEname,semesterType,ifCurrentSemester,ifHistorySemester,eduGroupCompanyId,schoolId,startTime,endTime}] |

### 成长记录 · 记录看板 / 统计导出

`#/archives 统计` — 6 个接口

| 方法 | 接口 | 关键返回字段 |
| --- | --- | --- |
| POST | `leave` `/api/alarm` |  |
| GET | `/api/demoExport` |  |
| GET | `/api/home-school/new-version-gray` |  |
| GET | `/api/new/getStudentGroupList/pc` |  |
| GET | `/api/template/listForStage` |  |
| GET | `/calendar/api/behaviorRecord/aiAssistant/enabled` | boolean |

### 成长记录 · 模板配置

`#/archivesTemplate` — 4 个接口

| 方法 | 接口 | 关键返回字段 |
| --- | --- | --- |
| GET | `/api/home-school/new-version-gray` |  |
| GET | `/api/home-school/templates` `?pageNum=1` |  |
| GET | `/api/home-school/typeWorkList` |  |
| GET | `/api/homeSchool/stageBySchool` |  |

### 成长记录 · v4 模板配置

`#/archivesTemplate/new` — 4 个接口

| 方法 | 接口 | 关键返回字段 |
| --- | --- | --- |
| GET | `/api/home-school/new-version-gray` |  |
| GET | `/api/home-school/templates` `?pageNum=1` |  |
| GET | `/api/home-school/typeWorkList` |  |
| GET | `/api/homeSchool/stageBySchool` |  |

### 成长记录 · 草稿箱 / 选择模板

`#/archives 草稿` — 4 个接口

| 方法 | 接口 | 关键返回字段 |
| --- | --- | --- |
| GET | `/api/draft/allSimpleDraft` `?pageSize=10` |  |
| GET | `/api/home-school/new-version-gray` |  |
| GET | `/api/homeSchool/selectTemplateList` `?enrolmentStatus=false` |  |
| GET | `/api/template/list` |  |

## G. 综合评价


### 学业进展

`#/studentCourse` — 20 个接口

| 方法 | 接口 | 关键返回字段 |
| --- | --- | --- |
| GET | `/api/getLearningOverviewConfig` `?stage=4&identityType=2&studentUserId=100000000001&semesterId=491` | [{code,name,ename,stage,enable,identityType,type,sort,courseEstimatedScoreList,externalEvaluationCriteriaList,sourceType}] |
| GET | `/api/listCourseAndScoreBySemId` `?studentUserId=100000000001&semesterId=491` | [{courseId,courseName,score,scoreColor,scoreLevel,bScore,ifLevel,ifScore}] |
| GET | `/api/taskRateSettings/resolve` `?studentId=100000000001` | {stage,taskSubmissionRate,punctualitySubmissionRate,teacherConfirmRate} |
| GET | `/calendar/api/behaviorRecord/listSubjectByStage` `?stage=4` | [{id,name,enName,code,status,disable,sortNo,remark,eduGroupCompanyId,schoolId,relatedcCoursesNumber,keyWord,pageSize,pageNum,color,icon,stageIds,stageIdsString,ratioCalculate,chapterEnable,knowledgeEnable,teachingMateria… |
| GET | `/calendar/api/behaviorSku/listSkuExchange` `?exchangeUserId=100000000001&status=&pageSize=999&pageNum=1&needBalance=true` | {count,cost,balance,pageNum,pageSize,total,recordList} |
| POST | `/calendar/api/exchange/count` | {studentId,studentName,groupId,groupName,chiefTutorId,chiefTutorName,revokeCount,recordConfigScore,recordConfigSubjectScore} |
| GET | `/calendar/api/newBehaviorRecord/behavior/calculation/list` `?stage=4` | [] |
| POST | `/calendar/api/newBehaviorRecord/earlyWarning/student/analysis` | {overview,levelDistribution,revokeCompare,revokeTrendChart,topWarnings} |
| GET | `/calendar/api/newBehaviorRecord/listBehaviorAllUseType` `?stage=4&filterEvaluator=false&includeRecordUsedBehavior=true&reportType=student&stuId=100000000001&gradeId=&startDay=2026-10-01&endDay=2026-10-31&scopeType=semester&semesterId=491` | [{id,key,name,enName,usageEntryCode,stageList,type,score,level,sort,usageType,mergeCalculation,baseScore,includeCalculation,scoreType,gradeIdList,icon,parentId,desc,enDesc,createTime,needConfirm}] |
| GET | `/calendar/api/newBehaviorRecord/listBehaviorTree` `?module=3&stage=4` | {header,data} |
| GET | `/calendar/api/newBehaviorRecord/listStudentBadge` `?studentId=100000000001&startDay=2026-10-01&endDay=2026-10-31` | {userId,userName,userEnName,avatar,unionId,groupId,groupName,groupEnName,unlockedQuantity,lockedQuantity,modelList} |
| GET | `/calendar/api/rank/getSchoolConfig` `?stage=4` | {id,behaviorManagement,stage,module,studentBaseScore,studentRankScore,groupBaseScore,groupRankScore,collegeBaseScore,readScope,writeScope,selectBehaviorConfigMode,showCollegeReport,showDormReport,adminOperatePermissions,… |
| POST | `/calendar/api/statistics/allStu/behavior` | {pageSize,pageNum,total,data,dynamicFiltersSupported} |
| POST | `/calendar/api/statistics/distributionChartDetails/activeBehavior` | {behaviorBoardRankModel,behaviorRadarChartModel} |
| POST | `/calendar/api/statistics/distributionChartDetails/radar` | {behaviorBoardRankModel,behaviorRadarChartModel} |
| GET | `/calendar/api/statistics/getTime` `?queryType=0` | {startTime,endTime} |
| GET | `/calendar/api/statistics/stu/detail` `?queryType=2&startTime=2026-10-01&endTime=2026-10-31&stuId=100000000001` | [{id,name,enName,unionId,avatar,groupNum,stuGroupName,stuGroupEnName,groupId,gradeId,sort,rank,lastRank,statisticsType,score,studentScoreModelList,earlyWarningCountDTO,baseScore,positiveScore,negativeScore,rewardScore,ma… |
| GET | `/calendar/api/statistics/stu/tutor` `?stuId=100000000001` | [{id,name,enName,unionId,sort,score,stage}] |
| POST | `/calendar/api/studentManagement/studentSearch` | [{unionId,userId,studentName,studentEnName,groupName,groupId,groupEnName,gradeId,gradeName,gradeEnName,stuNo,number,stage,stageName,stageEnName,avatar,studentFace,chiefTutorList,tutorList,room,enRoom,sex}] |
| GET | `/evaluation/api/ifShowLearningOverview` `?studentUserId=100000000001&semesterId=491&identityType=2` | number |

### 学生行为

`#/studentTemplate` — 26 个接口

| 方法 | 接口 | 关键返回字段 |
| --- | --- | --- |
| GET | `/api/listLearningOverview` `?semesterId=491&identityType=2&studentUserId=100000000001` | [{courseId,courseName,semesterId,semesterName,status,difficultyFactor,attendanceRate,taskSubmissionRate,punctualitySubmissionRate,courseScore,radarMapScore,totalScore,courseScoreLevel,color,mark,studyHabit,studyHabitColo… |
| GET | `/calendar/api/behaviorRecord/aiAssistant/enabled` | boolean |
| GET | `/calendar/api/behaviorRecord/getUserSubject` `?stage=4` | [{id,name,enName,code,status,disable,sortNo,remark,eduGroupCompanyId,schoolId,relatedcCoursesNumber,keyWord,pageSize,pageNum,color,icon,stageIds,stageIdsString,ratioCalculate,chapterEnable}] |
| GET | `/calendar/api/behaviorRecord/listSubjectByStage` `?stage=4` | [{id,name,enName,code,status,disable,sortNo,remark,eduGroupCompanyId,schoolId,relatedcCoursesNumber,keyWord,pageSize,pageNum,color,icon,stageIds,stageIdsString,ratioCalculate,chapterEnable}] |
| GET | `/calendar/api/behaviorSku/listSkuExchange` `?exchangeUserId=100000000001&status=&pageSize=999&pageNum=1&needBalance=true` | {count,cost,balance,pageNum,pageSize,total,recordList} |
| POST | `/calendar/api/exchange/count` | {studentId,studentName,groupId,groupName,chiefTutorId,chiefTutorName,revokeCount,recordConfigScore,recordConfigSubjectScore} |
| GET | `/calendar/api/newBehaviorRecord/behavior/calculation/list` `?stage=4` | [] |
| GET | `/calendar/api/newBehaviorRecord/behavior/grade` | [{stage,stageName,stageEnName,behaviorManagement,gradeList,groupList}] |
| GET | `/calendar/api/newBehaviorRecord/behavior/permission` `?stage=4` | {stage,behavior} |
| GET | `/calendar/api/newBehaviorRecord/checkConfigPermission` | boolean |
| GET | `/calendar/api/newBehaviorRecord/checkStageConfigPermission` `?stage=4` | {behaviorManagement,punishment,showReviewEntry,showStudentRecordApproval,showCarbonCopy,studentScoreList,studentReportViewMyTutor,descRow,showCreator,defaultHierarchyView,warningManagement,canSeeManualWarningButton,detai… |
| POST | `/calendar/api/newBehaviorRecord/earlyWarning/student/analysis` | {overview,levelDistribution,revokeCompare,revokeTrendChart,topWarnings} |
| GET | `/calendar/api/newBehaviorRecord/listBehavior` `?module=3&stage=4` | [] |
| GET | `/calendar/api/newBehaviorRecord/listBehaviorAllUseType` `?stage=4&filterEvaluator=false&includeRecordUsedBehavior=true&reportType=student&stuId=100000000001&gradeId=&startDay=2026-10-01&endDay=2026-10-31&scopeType=semester&semesterId=491` | [{id,key,name,enName,usageEntryCode,stageList,type,score,level,sort,usageType,mergeCalculation,baseScore,includeCalculation,scoreType,gradeIdList,icon,parentId,desc,enDesc}] |
| GET | `/calendar/api/newBehaviorRecord/listBehaviorTree` `?module=3&stage=4` | {header,data} |
| GET | `/calendar/api/newBehaviorRecord/listStudentBadge` `?studentId=100000000001&startDay=2026-10-01&endDay=2026-10-31` | {userId,userName,userEnName,avatar,unionId,groupId,groupName,groupEnName,unlockedQuantity,lockedQuantity,modelList} |
| POST | `/calendar/api/newBehaviorRecord/write/group` | [{groupId,groupName,groupEnName,gradeId,gradeName,gradeEnName,stuGroupSort,myClass,chiefTutorClass}] |
| GET | `/calendar/api/rank/getSchoolConfig` `?stage=4` | {id,behaviorManagement,stage,module,studentBaseScore,studentRankScore,groupBaseScore,groupRankScore,collegeBaseScore,readScope,writeScope,selectBehaviorConfigMode,showCollegeReport,showDormReport,adminOperatePermissions,… |
| POST | `/calendar/api/statistics/allStu/behavior` | {pageSize,pageNum,total,data,dynamicFiltersSupported} |
| POST | `/calendar/api/statistics/behaviorSummary/indicator/detail/batch` | {overall:755:0,overall:756:1,overall:757:2,overall:758:3,overall:759:4,overall:760:5} |
| POST | `/calendar/api/statistics/distributionChartDetails/activeBehavior` | {behaviorBoardRankModel,behaviorRadarChartModel} |
| POST | `/calendar/api/statistics/distributionChartDetails/radar` | {behaviorBoardRankModel,behaviorRadarChartModel} |
| GET | `/calendar/api/statistics/getTime` `?queryType=0` | {startTime,endTime} |
| GET | `/calendar/api/statistics/stu/detail` `?queryType=2&startTime=2026-10-01&endTime=2026-10-31&stuId=100000000001` | [{id,name,enName,unionId,avatar,groupNum,stuGroupName,stuGroupEnName,groupId,gradeId,sort,rank,lastRank,statisticsType,score,studentScoreModelList,earlyWarningCountDTO,baseScore,positiveScore,negativeScore}] |
| GET | `/calendar/api/statistics/stu/tutor` `?stuId=100000000001` | [{id,name,enName,unionId,sort,score,stage}] |
| POST | `/calendar/api/studentManagement/studentSearch` | [{unionId,userId,studentName,studentEnName,groupName,groupId,groupEnName,gradeId,gradeName,gradeEnName,stuNo,number,stage,stageName,stageEnName,avatar,studentFace,chiefTutorList,tutorList,room}] |

### 成长画像

`#/stage` — 6 个接口

| 方法 | 接口 | 关键返回字段 |
| --- | --- | --- |
| GET | `evaluation` `/api/all/semester` | [{id,schoolYearId,name,ename,semesterId,semesterName,officialSemesterName,semesterAliasName,semesterEnName,semesterAliasEnName,ifCurrentSemester,stageList,growthAimId}] |
| GET | `evaluation` `/api/card_list` `?pageNo=1&pageSize=1000` | {stage,pageNo,identity,pageSize,list,totalCount,isPower,ifAdmin} |
| GET | `evaluation` `/api/current_user` | {name,avatar,userId,notifyCount,identify,currentIdentity,childrenInfoList,currentChildId,currentChildName,identityShowName,studentNo,phoneNumber,sex,email,reviewAimPower,ifDefenceWhiteList,ifMTCWhiteList,literacyPermissi… |
| GET | `evaluation` `/api/portrait/createPermission` | {isPower,canCreatePortrait} |
| GET | `evaluation` `/api/power/stageList` | [{stageId,stage,stageName,stageEname,subjectList,sort}] |
| POST | `px.effirst.com` `/api/v1/jssdk/upload` `?wpk-header=app%3Ddta_1_159782153%26cp%3Dnone%26de%3D4%26seq%3D17920545178054%26tm%3D1792054517%26ud%3DREDACTED%26ver%3Dnull%26type%3Djsfsperf%26sver%3D1.2.9%26sign%3DREDACTED` |  |

### 素养进展

`#/literacy` — 4 个接口

| 方法 | 接口 | 关键返回字段 |
| --- | --- | --- |
| GET | `evaluation` `/api/currentUser` | {name,avatar,userId,notifyCount,identify,currentIdentity,childrenInfoList,currentChildId,currentChildName,identityShowName,studentNo,phoneNumber,sex,email,reviewAimPower,ifDefenceWhiteList,ifMTCWhiteList,literacyPermissi… |
| GET | `evaluation` `/api/evidence/permissions` `?studentId=100000000001` | boolean |
| GET | `evaluation` `/api/indicator/listEvidence` `?pageNum=1&pageSize=10&role=student` | {pageSize,pageNum,total,data} |
| GET | `evaluation` `/api/indicator/listIndicator` `?ifCompulsory=true&ifElective=true` | [{id,name,ename,description,descriptionEn,progress,levelName,color,remark,level,sort,enable,ifDisabled,status,earnedNum,earningNum,notStartNum,bizTypeCode,typeCode,subjectId,subjectIdList,parentId}] |

### 素养答辩

`#/defense` — 1 个接口

| 方法 | 接口 | 关键返回字段 |
| --- | --- | --- |
| GET | `evaluation` `/api/defence/defencePlanList` | [] |

### 素养成绩单

`#/literacyReportCardOfStudent` — 8 个接口

| 方法 | 接口 | 关键返回字段 |
| --- | --- | --- |
| GET | `evaluation` `/api/evaluation/getTemplateByCourseIdAndSemesterId` `?semesterId=12&courseId=187` | {id,name,ename,semesterId,semesterName,schoolYearId,suitableStageList,suitableStageName,suitableScope,suitableGradeList,subjectScope,suitableSubjectList,suitableCourseInfoList,bScore,scoreEvaluationCriterionId,externalTy… |
| GET | `evaluation` `/api/evaluation/scheme/ifViewPermissions` `?semesterId=12&courseId=187` | number |
| GET | `evaluation` `/api/getEvaluation` `?semesterId=12&courseId=187` | null |
| GET | `evaluation` `/api/getEvaluationFrame` `?courseId=187&semesterId=12&groupIds=` | {id,createTime,modifyTime,courseId,semesterId,bWeights,bScore,bHabit,evaluationCriterionId,totalScore,evaluationCategoryResponses} |
| GET | `evaluation` `/api/ifLockScore` `?courseId=187` | boolean |
| GET | `evaluation` `/api/selectGroupInfo` `?semesterId=12&courseId=187` | [] |
| GET | `evaluation` `/api/selectSemesterBySchoolId` `?schoolYearId=6` | [{id,yearId,schName,schEname,semId,semName,semEname,ifCurrentSemester,ifHistorySemester,eduGroupCompanyId,schoolId,startTime,endTime}] |
| GET | `evaluation` `/task/api/enrolmentPlan/findScoreReportList` `?studentUserId=100000000001` | [] |

## H. 学生行为 / 德育


### 行为管理（学生行为明细）

`#/studentTemplate 行为明细` — 43 个接口

| 方法 | 接口 | 关键返回字段 |
| --- | --- | --- |
| GET | `/api/listYearAndSemester` | [{id,yearId,schName,schEname,semId,semName,semEname,semesterType,ifCurrentSemester,ifHistorySemester,eduGroupCompanyId,schoolId,startTime,endTime}] |
| GET | `/api/new/group/list/pc` `?matchName=` |  |
| POST | `/api/plan/pageList` |  |
| GET | `/calendar/api/behaviorRecord/aiAssistant/enabled` | boolean |
| GET | `/calendar/api/behaviorRecord/getOwnChildrenInfo` |  |
| GET | `/calendar/api/behaviorRecord/getUserSubject` `?stage=4` | [{id,name,enName,code,status,disable,sortNo,remark,eduGroupCompanyId,schoolId,relatedcCoursesNumber,keyWord,pageSize,pageNum,color,icon,stageIds,stageIdsString,ratioCalculate,chapterEnable}] |
| GET | `/calendar/api/behaviorRecord/groupAnalyze` `?groupId=` |  |
| GET | `/calendar/api/behaviorRecord/listSubjectByStage` `?stage=4` | [{id,name,enName,code,status,disable,sortNo,remark,eduGroupCompanyId,schoolId,relatedcCoursesNumber,keyWord,pageSize,pageNum,color,icon,stageIds,stageIdsString,ratioCalculate,chapterEnable}] |
| GET | `/calendar/api/behaviorSku/listSku` `?stage=1` |  |
| GET | `/calendar/api/behaviorSku/listSkuExchange` `?exchangeUserId=100000000001&status=&pageSize=999&pageNum=1&needBalance=true` | {count,cost,balance,pageNum,pageSize,total,recordList} |
| POST | `/calendar/api/classBehaviorRecord/allStu/behavior` |  |
| GET | `/calendar/api/classBehaviorRecord/behavior/grade` |  |
| POST | `/calendar/api/exchange/count` | {studentId,studentName,groupId,groupName,chiefTutorId,chiefTutorName,revokeCount,recordConfigScore,recordConfigSubjectScore} |
| GET | `/calendar/api/newBehaviorRecord/behavior/calculation/list` `?stage=4` | [] |
| GET | `/calendar/api/newBehaviorRecord/behavior/grade` | [{stage,stageName,stageEnName,behaviorManagement,gradeList,groupList}] |
| GET | `/calendar/api/newBehaviorRecord/behavior/permission` `?stage=4` | {stage,behavior} |
| GET | `/calendar/api/newBehaviorRecord/checkConfigPermission` | boolean |
| GET | `/calendar/api/newBehaviorRecord/checkStageConfigPermission` `?stage=4` | {behaviorManagement,punishment,showReviewEntry,showStudentRecordApproval,showCarbonCopy,studentScoreList,studentReportViewMyTutor,descRow,showCreator,defaultHierarchyView,warningManagement,canSeeManualWarningButton,detai… |
| GET | `/calendar/api/newBehaviorRecord/earlyWarning/list` `?stage=1` |  |
| POST | `/calendar/api/newBehaviorRecord/earlyWarning/student/analysis` | {overview,levelDistribution,revokeCompare,revokeTrendChart,topWarnings} |
| GET | `/calendar/api/newBehaviorRecord/listBadge` `?stage=1` |  |
| GET | `/calendar/api/newBehaviorRecord/listBehavior` `?module=3&stage=4` | [] |
| GET | `/calendar/api/newBehaviorRecord/listBehaviorAllUseType` `?stage=4&filterEvaluator=false&includeRecordUsedBehavior=true&reportType=student&stuId=100000000001&gradeId=&startDay=2026-10-01&endDay=2026-10-31&scopeType=semester&semesterId=491` | [{id,key,name,enName,usageEntryCode,stageList,type,score,level,sort,usageType,mergeCalculation,baseScore,includeCalculation,scoreType,gradeIdList,icon,parentId,desc,enDesc}] |
| GET | `/calendar/api/newBehaviorRecord/listBehaviorTree` `?module=3&stage=4` | {header,data} |
| GET | `/calendar/api/newBehaviorRecord/listStudentBadge` `?studentId=100000000001&startDay=2026-10-01&endDay=2026-10-31` | {userId,userName,userEnName,avatar,unionId,groupId,groupName,groupEnName,unlockedQuantity,lockedQuantity,modelList} |
| GET | `/calendar/api/newBehaviorRecord/listTag` `?keyword=` |  |
| GET | `/calendar/api/newBehaviorRecord/listTeacherInfo` |  |
| POST | `/calendar/api/newBehaviorRecord/write/group` | [{groupId,groupName,groupEnName,gradeId,gradeName,gradeEnName,stuGroupSort,myClass,chiefTutorClass}] |
| GET | `/calendar/api/rank/getSchoolConfig` `?stage=4` | {id,behaviorManagement,stage,module,studentBaseScore,studentRankScore,groupBaseScore,groupRankScore,collegeBaseScore,readScope,writeScope,selectBehaviorConfigMode,showCollegeReport,showDormReport,adminOperatePermissions,… |
| POST | `/calendar/api/statistics/allStu/behavior` | {pageSize,pageNum,total,data,dynamicFiltersSupported} |
| POST | `/calendar/api/statistics/behaviorSummary/indicator/detail/batch` | {overall:755:0,overall:756:1,overall:757:2,overall:758:3,overall:759:4,overall:760:5} |
| POST | `/calendar/api/statistics/distributionChartDetails/activeBehavior` | {behaviorBoardRankModel,behaviorRadarChartModel} |
| POST | `/calendar/api/statistics/distributionChartDetails/radar` | {behaviorBoardRankModel,behaviorRadarChartModel} |
| GET | `/calendar/api/statistics/getTime` `?queryType=0` | {startTime,endTime} |
| GET | `/calendar/api/statistics/group/analyze` `?queryType=0` |  |
| GET | `/calendar/api/statistics/group/behaviorAnalyze` `?queryType=0` |  |
| GET | `/calendar/api/statistics/group/chiefTutor` `?groupId=` |  |
| GET | `/calendar/api/statistics/group/dayAnalyze` `?queryType=0` |  |
| GET | `/calendar/api/statistics/stu/behaviorAnalyze` `?queryType=0` |  |
| GET | `/calendar/api/statistics/stu/dayAnalyze` `?queryType=0` |  |
| GET | `/calendar/api/statistics/stu/detail` `?queryType=2&startTime=2026-10-01&endTime=2026-10-31&stuId=100000000001` | [{id,name,enName,unionId,avatar,groupNum,stuGroupName,stuGroupEnName,groupId,gradeId,sort,rank,lastRank,statisticsType,score,studentScoreModelList,earlyWarningCountDTO,baseScore,positiveScore,negativeScore}] |
| GET | `/calendar/api/statistics/stu/tutor` `?stuId=100000000001` | [{id,name,enName,unionId,sort,score,stage}] |
| POST | `/calendar/api/studentManagement/studentSearch` | [{unionId,userId,studentName,studentEnName,groupName,groupId,groupEnName,gradeId,gradeName,gradeEnName,stuNo,number,stage,stageName,stageEnName,avatar,studentFace,chiefTutorList,tutorList,room}] |

### 行为基础设置

`#/behaviorBase` — 6 个接口

| 方法 | 接口 | 关键返回字段 |
| --- | --- | --- |
| GET | `/calendar/api/behaviorRecord/aiAssistant/enabled` | boolean |
| GET | `/calendar/api/behaviorRecord/listSubjectByStage` `?stage=4` | [{id,name,enName,code,status,disable,sortNo,remark,eduGroupCompanyId,schoolId,relatedcCoursesNumber,keyWord,pageSize,pageNum,color,icon,stageIds,stageIdsString,ratioCalculate,chapterEnable}] |
| GET | `/calendar/api/newBehaviorRecord/listBehavior` `?module=3&stage=4` | [] |
| GET | `/calendar/api/rank/getSchoolConfig` `?stage=4` | {id,behaviorManagement,stage,module,studentBaseScore,studentRankScore,groupBaseScore,groupRankScore,collegeBaseScore,readScope,writeScope,selectBehaviorConfigMode,showCollegeReport,showDormReport,adminOperatePermissions,… |
| GET | `/course/api/role/baseTag/roleList` `?schoolId=1` |  |
| GET | `/course/api/schoolYear/listSchoolYear` `?schoolId=1` |  |

### 好习惯与服务登记

`#/好习惯与服务` — 4 个接口

| 方法 | 接口 | 关键返回字段 |
| --- | --- | --- |
| GET | `px.effirst.com` `/api/v1/jconfig` `?wpk-header=app%3Ddta_1_159782153%26tm%3D1792054516%26ud%3DREDACTED%26sver%3D1.2.9%26sign%3DREDACTED` |  |
| POST | `px.effirst.com` `/api/v1/jssdk/upload` `?wpk-header=app%3Ddta_1_159782153%26cp%3Dnone%26de%3D4%26seq%3D17920545178054%26tm%3D1792054517%26ud%3DREDACTED%26ver%3Dnull%26type%3Djsfsperf%26sver%3D1.2.9%26sign%3DREDACTED` |  |
| GET | `/api/board/habitEvaluationPlanList` `?semesterId=491` |  |
| GET | `/api/listYearAndSemester` | [{id,yearId,schName,schEname,semId,semName,semEname,semesterType,ifCurrentSemester,ifHistorySemester,eduGroupCompanyId,schoolId,startTime,endTime}] |

### 周计划

`#/ 周计划` — 8 个接口

| 方法 | 接口 | 关键返回字段 |
| --- | --- | --- |
| GET | `/api/appValueConfig` `?key=pcParentStudentConfig` | {schoolIds,layoutSwitch,userIds} |
| GET | `/api/listYearAndSemester` | [{id,yearId,schName,schEname,semId,semName,semEname,semesterType,ifCurrentSemester,ifHistorySemester,eduGroupCompanyId,schoolId,startTime,endTime}] |
| GET | `/api/new/group/list/pc` `?matchName=` |  |
| GET | `/api/plan/checkUserIsDirectorOfTeaching` |  |
| POST | `/api/plan/detail` |  |
| GET | `/api/plan/getOpenCourseStageList` |  |
| POST | `/api/plan/pageList` |  |
| POST | `/api/plan/pageListPlanWeek` |  |

### 评比规则 / 审批

`#/ 评比` — 3 个接口

| 方法 | 接口 | 关键返回字段 |
| --- | --- | --- |
| GET | `/calendar/api/behaviorRecord/aiAssistant/enabled` | boolean |
| GET | `/calendar/api/newBehaviorRecord/listBehavior` `?module=3&stage=4` | [] |
| GET | `/calendar/api/rank/getSchoolConfig` `?stage=4` | {id,behaviorManagement,stage,module,studentBaseScore,studentRankScore,groupBaseScore,groupRankScore,collegeBaseScore,readScope,writeScope,selectBehaviorConfigMode,showCollegeReport,showDormReport,adminOperatePermissions,… |

### 自动记录规则 / 指标日志

`#/autoRecord` — 5 个接口

| 方法 | 接口 | 关键返回字段 |
| --- | --- | --- |
| GET | `/api/stage/list` |  |
| GET | `/calendar/api/behaviorRecord/aiAssistant/enabled` | boolean |
| GET | `/calendar/api/rank/getSchoolConfig` `?stage=4` | {id,behaviorManagement,stage,module,studentBaseScore,studentRankScore,groupBaseScore,groupRankScore,collegeBaseScore,readScope,writeScope,selectBehaviorConfigMode,showCollegeReport,showDormReport,adminOperatePermissions,… |
| GET | `/calendar/api/rank/listRelatedBehavior` `?stage=1` |  |
| GET | `/calendar/api/search/grades` |  |

## I. 未来规划（升学）


### 选校单

`#/furtherEducationPlanning/shortlists` — 13 个接口

| 方法 | 接口 | 关键返回字段 |
| --- | --- | --- |
| POST | `/api/achievement/result_wall` | {pageSize,pageNum,total,data} |
| GET | `/api/enrolmentPlan/acl` `?code=enrolmentTutor` | {overview,enrolmentPrepare} |
| GET | `/api/enrolmentPlan/baseWriteTemplateInfo` | {setStatus,list} |
| GET | `/api/enrolmentPlan/country` | [{countryId,countryName,countryEnName,num}] |
| GET | `/api/enrolmentPlan/gradeList` | [{gradeId,stageId,name,gradeName,gradeEnName,currentPaperGradeStatus}] |
| GET | `/api/enrolmentPlan/groupList` `?gradeId=` | [{groupId,sort,groupName,groupEName,groupEnName,courseTeacherNames,scoreSectionAnalyseRow,studentList}] |
| GET | `/api/enrolmentPlan/possibilityType` | [{typeId,typeName,typeEnName,num,sort}] |
| GET | `/api/enrolmentPlan/schoolYearList` | [{schoolYearId,schoolYear,schoolYearName,schoolYearEnglishName,ifCurrentSchoolYear,semesterList,current}] |
| GET | `/api/enrolmentPlan/specialtyTypeList` | [{specialtyTypeId,specialtyTypeName,specialtyTypeEnName,sortNum,num,adminIds}] |
| GET | `/api/enrolmentPlan/studentInfo` | {studentUserId,studentName,studentEnName,avatar,avatarUrl,groupId,groupName,groupEnName,sex,enrolmentTutorList,planCountryList,planSpecialtyTypeList,schoolYear,tutorList,chiefTutorList,universityList} |
| GET | `/api/enrolmentPlan/targetSchoolByStudent` `?schoolYearId=&gradeId=&groupId=&studentName=&countryId=&possibilityType=&universityId=&specialtyName=&specialtyTypeId=&pageSize=30&pageNum=1` | {total,data,columnList,courseNameType,keyword,scholarshipCount,scholarshipInfo} |
| GET | `/api/enrolmentPlan/universityList` `?countryId=&pageSize=30&pageNum=1` | {total,data,columnList,courseNameType,keyword,scholarshipCount,scholarshipInfo} |
| POST | `/calendar/api/statistics/behaviorSummary/indicator/detail/batch` | {overall:755:0,overall:756:1,overall:757:2,overall:758:3,overall:759:4,overall:760:5} |

### 成绩单

`#/furtherEducationPlanning 成绩单` — 2 个接口

| 方法 | 接口 | 关键返回字段 |
| --- | --- | --- |
| GET | `/api/enrolmentPlan/getPlanList` | [] |
| GET | `/api/enrolmentPlan/permission` | boolean |

### 文书

`#/furtherEducationPlanning/preparation/essays` — 13 个接口

| 方法 | 接口 | 关键返回字段 |
| --- | --- | --- |
| GET | `/api/currentUser` | {name,enName,avatar,userId,identify,identifies,currentIdentity,childrenInfoList,currentChildId,currentChildName,identityShowName,studentNo,phoneNumber,sex,email,grade,stage,reviewExamAnalysisPower,classEvaluationIsPower,… |
| GET | `/api/enrolmentPlan/acl` `?code=enrolmentTutor` | {overview,enrolmentPrepare} |
| POST | `/api/enrolmentPlan/applicationEssayList` |  |
| GET | `/api/enrolmentPlan/applicationEssayPlatformList` |  |
| GET | `/api/enrolmentPlan/applicationEssayStatusEnum` |  |
| GET | `/api/enrolmentPlan/applicationEssayStudentList` |  |
| POST | `/api/enrolmentPlan/applicationEssayTabCount` |  |
| GET | `/api/enrolmentPlan/applicationEssayTypeList` |  |
| GET | `/api/enrolmentPlan/gradeList` | [{gradeId,stageId,name,gradeName,gradeEnName,currentPaperGradeStatus}] |
| GET | `/api/enrolmentPlan/schoolYearList` | [{schoolYearId,schoolYear,schoolYearName,schoolYearEnglishName,ifCurrentSchoolYear,semesterList,current}] |
| GET | `/api/enrolmentPlan/specialtyTypeList` | [{specialtyTypeId,specialtyTypeName,specialtyTypeEnName,sortNum,num,adminIds}] |
| GET | `/api/getAllTeachersByOrg` `?matchName=` |  |
| GET | `/api/homeSchool/getSchoolRoleList` |  |

### X 档案

`#/furtherEducationPlanning X档案` — 7 个接口

| 方法 | 接口 | 关键返回字段 |
| --- | --- | --- |
| GET | `/api/enrolmentPlan/acl` `?code=enrolmentTutor` | {overview,enrolmentPrepare} |
| GET | `/api/enrolmentPlan/fileType/fileList` `?typeId=` |  |
| GET | `/api/enrolmentPlan/fileType/infoList` |  |
| GET | `/api/enrolmentPlan/fileTypeList` |  |
| GET | `/api/enrolmentPlan/fileTypeListNum` |  |
| GET | `/api/enrolmentPlan/gradeList` | [{gradeId,stageId,name,gradeName,gradeEnName,currentPaperGradeStatus}] |
| GET | `/api/enrolmentPlan/groupList` `?gradeId=` | [{groupId,sort,groupName,groupEName,groupEnName,courseTeacherNames,scoreSectionAnalyseRow,studentList}] |

### 学生列表

`#/furtherEducationPlanning 学生列表` — 4 个接口

| 方法 | 接口 | 关键返回字段 |
| --- | --- | --- |
| GET | `/api/enrolmentPlan/acl` `?code=enrolmentTutor` | {overview,enrolmentPrepare} |
| GET | `/api/enrolmentPlan/gradeList` | [{gradeId,stageId,name,gradeName,gradeEnName,currentPaperGradeStatus}] |
| GET | `/api/enrolmentPlan/groupList` `?gradeId=` | [{groupId,sort,groupName,groupEName,groupEnName,courseTeacherNames,scoreSectionAnalyseRow,studentList}] |
| GET | `/api/enrolmentPlan/studentList` `?queryType=1` |  |

### 标化考试

`#/furtherEducationPlanning/preparation/testing` — 5 个接口

| 方法 | 接口 | 关键返回字段 |
| --- | --- | --- |
| GET | `/api/currentUser` | {name,enName,avatar,userId,identify,identifies,currentIdentity,childrenInfoList,currentChildId,currentChildName,identityShowName,studentNo,phoneNumber,sex,email,grade,stage,reviewExamAnalysisPower,classEvaluationIsPower,… |
| GET | `/api/enrolmentPlan/acl` `?code=enrolmentTutor` | {overview,enrolmentPrepare} |
| GET | `/api/evaluation/indicator/ifHighSchoolStudent` |  |
| GET | `/api/standardizedTest/listByStudent` `?pageNum=1` |  |
| GET | `/api/standardizedTest/numByStudent` `?standardizedTestCategory=language` |  |

### 面谈记录

`#/furtherEducationPlanning/communication` — 3 个接口

| 方法 | 接口 | 关键返回字段 |
| --- | --- | --- |
| GET | `/api/appValueConfig` `?key=pcParentStudentConfig` | {schoolIds,layoutSwitch,userIds} |
| GET | `/api/currentUser` | {name,enName,avatar,userId,identify,identifies,currentIdentity,childrenInfoList,currentChildId,currentChildName,identityShowName,studentNo,phoneNumber,sex,email,grade,stage,reviewExamAnalysisPower,classEvaluationIsPower,… |
| GET | `/api/messageCenter/count` | {totalRead,unreadTotal} |

### 数据分析

`#/furtherEducationPlanning 数据分析` — 2 个接口

| 方法 | 接口 | 关键返回字段 |
| --- | --- | --- |
| GET | `/api/currentUser` | {name,enName,avatar,userId,identify,identifies,currentIdentity,childrenInfoList,currentChildId,currentChildName,identityShowName,studentNo,phoneNumber,sex,email,grade,stage,reviewExamAnalysisPower,classEvaluationIsPower,… |
| GET | `/api/enrolmentPlan/acl` `?code=enrolmentTutor` | {overview,enrolmentPrepare} |

### 成绩单（升学）

`#/furtherEducationPlanning 成绩单2` — 3 个接口

| 方法 | 接口 | 关键返回字段 |
| --- | --- | --- |
| GET | `/api/currentUser` | {name,enName,avatar,userId,identify,identifies,currentIdentity,childrenInfoList,currentChildId,currentChildName,identityShowName,studentNo,phoneNumber,sex,email,grade,stage,reviewExamAnalysisPower,classEvaluationIsPower,… |
| GET | `/api/enrolmentPlan/getPlanList` | [] |
| GET | `/api/enrolmentPlan/permission` | boolean |

### 院校库 / 专业分类 / 基础设置

`#/furtherEducationPlanning/universities` — 8 个接口

| 方法 | 接口 | 关键返回字段 |
| --- | --- | --- |
| GET | `/api/enrolmentPlan/acl` `?code=enrolmentTutor` | {overview,enrolmentPrepare} |
| GET | `/api/enrolmentPlan/alreadyStages` |  |
| GET | `/api/enrolmentPlan/country` | [{countryId,countryName,countryEnName,num}] |
| GET | `/api/enrolmentPlan/specialtyTypeList` | [{specialtyTypeId,specialtyTypeName,specialtyTypeEnName,sortNum,num,adminIds}] |
| GET | `/api/enrolmentPlan/universityList` `?countryId=&pageSize=30&pageNum=1` | {total,data,columnList,courseNameType,keyword,scholarshipCount,scholarshipInfo} |
| POST | `/api/enrolmentPlan/visitRecordList` |  |
| GET | `/api/feedback/stageBySchool` |  |
| GET | `/api/getAllTeachersByOrg` `?matchName=` |  |

## J. 评估练习


### 错题集

`#/mistakesCollection` — 9 个接口

| 方法 | 接口 | 关键返回字段 |
| --- | --- | --- |
| GET | `/api/course/taskPublishs` `?courseId=1086&inCludeTaskStatus=0&pageNum=1&pageSize=50&schoolYearId=321&semesterId=491&sortType=1` | {pageSize,pageNum,total,data} |
| GET | `/api/currentUser` | {name,enName,avatar,userId,identify,identifies,currentIdentity,childrenInfoList,currentChildId,currentChildName,identityShowName,studentNo,phoneNumber,sex,email,grade,stage,reviewExamAnalysisPower,classEvaluationIsPower,… |
| GET | `/api/listUnitUnderCourseStudent` `?courseId=1086&semesterId=491` | [{id,semesterId,courseId,name,ename,startTime,endTime,startTimeStamp,endTimeStamp,status,orgId,studentVisible,activityResponseList,targetDTOList,indicatorTreeResponses,teacherResourceShowModels,elementContentResponseList… |
| GET | `/api/listYearAndSemester` | [{id,yearId,schName,schEname,semId,semName,semEname,semesterType,ifCurrentSemester,ifHistorySemester,eduGroupCompanyId,schoolId,startTime,endTime}] |
| GET | `/api/my/classroom/courses` `?schoolYearId=321&semesterId=491&withNoticeStatus=true` | {pageSize,pageNum,total,data} |
| GET | `/api/question/level/list` | [{code,levelName}] |
| GET | `/api/schoolYear` | [{schoolYearId,schoolYear,schoolYearName,schoolYearEnglishName,ifCurrentSchoolYear,semesterList,current}] |
| GET | `/api/v2/wrong-questions/available-subjects` | [] |
| POST | `/message/api/messageCenter/v2/page` | {pageSize,pageNum,total,data} |

## K. 公开课 / 听评课


### 公开课

`#/coursePublic` — 13 个接口

| 方法 | 接口 | 关键返回字段 |
| --- | --- | --- |
| GET | `/api/get/openLessonList` `?queryType=` |  |
| GET | `/api/openLesson/listLessonOpenClassification` |  |
| GET | `/api/openLesson/options` `?ifAllSubject=true` |  |
| GET | `/api/preview_file` `?id=10793782` |  |
| GET | `/api/user/relation/acl` |  |
| GET | `/api/user/relation/checkPublishDiagnosticLessonPermission` |  |
| GET | `/api/user/relation/lessonSchoolConfig` |  |
| GET | `/evaluation/api/get/growthAimFeedback` `?growthAimId=925&studentId=100000000001` | null |
| GET | `/evaluation/api/get/growthAimList` `?growthAimId=925&studentId=100000000001` | {studentAimEditStatus,growthSettingListResponse,canSubmit} |
| GET | `/evaluation/api/get/studentInfo` `?semesterId=491&studentId=100000000001` | {studentUserId,studentNo,studentName,studentEName,userId,name,ename,userUUId,headPortrait,growthAimBeginDate,tutorHeadPortrait,teacherName,teacherCnName,teacherEnName,summaryTeacherId,summaryTeacherName,summaryTeacherCnN… |
| GET | `/evaluation/api/growthAim/aimList` `?studentId=100000000001&growthAimId=925` | [] |
| GET | `/evaluation/api/growthAim/selectFile` `?growthAimId=925&studentId=100000000001` | [] |
| GET | `/evaluation/api/schoolYear/semester` `?planType=1&studentId=100000000001` | [{id,name,ename,semesterResponseList}] |

### 听课记录 / 教学反思 / 评价

`#/listenRecord 系列` — 30 个接口

| 方法 | 接口 | 关键返回字段 |
| --- | --- | --- |
| GET | `/api/all/course/grades` |  |
| GET | `/api/appValueConfig` `?key=pcParentStudentConfig` | {schoolIds,layoutSwitch,userIds} |
| GET | `/api/course/listCoursesBySemId` `?semId=491` | [{courseId,courseName,courseEnName,coursePicture,subjectIcon,subjectColor,suitGradeName,suitGradeList,suitSujectList,schoolYearName,schoolYearId,sortNo,grade}] |
| GET | `/api/currentUser` | {name,enName,avatar,userId,identify,identifies,currentIdentity,childrenInfoList,currentChildId,currentChildName,identityShowName,studentNo,phoneNumber,sex,email,grade,stage,reviewExamAnalysisPower,classEvaluationIsPower,… |
| GET | `/api/file/preview` `?previewId=10924054` |  |
| GET | `/api/getAllTeachers` `?matchName=` |  |
| GET | `/api/lesson/getReflectionOrRecordByLessonId` `?typeSource=12` |  |
| GET | `/api/lesson/lectureRecordAndTeachingReflection` |  |
| GET | `/api/list/all/subject` |  |
| POST | `/api/listSchoolConfig` |  |
| GET | `/api/listYearAndSemester` | [{id,yearId,schName,schEname,semId,semName,semEname,semesterType,ifCurrentSemester,ifHistorySemester,eduGroupCompanyId,schoolId,startTime,endTime}] |
| GET | `/api/messageCenter/count` | {totalRead,unreadTotal} |
| GET | `/api/my/currentCourses` | {pageSize,pageNum,total,data} |
| GET | `/api/openLesson/options` `?ifAllSubject=true` |  |
| GET | `/api/openLesson/permission` |  |
| GET | `/api/stage/list` |  |
| GET | `/api/user/relation/acl` |  |
| GET | `/api/user/relation/checkIfCanSetStructuredListen` |  |
| GET | `/api/user/relation/grayFeatures` |  |
| GET | `/api/user/relation/ifDirectorOfTeachingOrSubjectChief` |  |
| GET | `/api/user/relation/lessonList` `?semesterId=491` |  |
| GET | `/api/user/relation/lessonListStatistics` `?semesterId=491` |  |
| GET | `/api/user/relation/lessonSchoolConfig` |  |
| GET | `/api/user/relation/listenStatistics` `?semesterId=491` |  |
| GET | `/api/user/relation/listenSubjectList` `?semesterId=491` |  |
| GET | `/api/user/relation/myRecordList` `?pageSize=10` |  |
| GET | `/api/user/relation/openLessonCalendar` `?startTime=2026-10-01%2000%3A00%3A00` |  |
| GET | `/api/user/relation/openLessonList` `?pageNum=1` |  |
| GET | `/api/user/relation/recordList` `?pageSize=10` |  |
| GET | `/api/user/relation/semesterStatistics` `?semesterId=491` |  |

## L. 工具箱 → 子应用


### 荣誉

`evaluation.yungu.org/#/activityParentSide` — 3 个接口

| 方法 | 接口 | 关键返回字段 |
| --- | --- | --- |
| GET | `evaluation` `/api/currentUser` | {name,avatar,userId,notifyCount,identify,currentIdentity,childrenInfoList,currentChildId,currentChildName,identityShowName,studentNo,phoneNumber,sex,email,reviewAimPower,ifDefenceWhiteList,ifMTCWhiteList,literacyPermissi… |
| GET | `evaluation` `/api/evaluation/criterion/list` | [{id,name,remark}] |
| GET | `evaluation` `/api/honor/applyHonorActivityList` | [{activityApplyId,activityApplyName,activityApplyEName,studyStage,studyStageName,studyStageEnName,status,statusName,startTime,endTime,type,typeName,managerIds,notes,standard,awardTime,semesterId,applyMinCount,applyMaxCou… |

### 校内外活动

`profile.yungu.org/activity/#/activityV2` — 6 个接口

| 方法 | 接口 | 关键返回字段 |
| --- | --- | --- |
| GET | `profile` `/api/activities/all/semester` | [{id,schoolYearId,name,ename,semesterId,semesterName,semesterAliasName,semesterEnName,semesterAliasEnName,semesterStart,ifCurrentSemester}] |
| GET | `profile` `/api/activity-v2/activities` `?view=square&page=1&pageSize=3&sort=latest` | {page,pageSize,total,items} |
| GET | `profile` `/api/activity-v2/declarations` `?page=1&pageSize=100` | {page,pageSize,total,items} |
| GET | `profile` `/api/activity-v2/results/mine` `?page=1&pageSize=100` | [] |
| GET | `profile` `/api/activity-v2/types` `?page=1&pageSize=100` | [{id,parentConfigId,configKind,typeCode,typeName,typeNameEn,stageScope,resultUnit,resultStep,resultValueMode,statisticsMode,statisticsKey,configJson,configVersion,status,eduGroupcompanyId}] |
| GET | `profile` `/api/currentUser` | {name,avatar,userId,identifies,currentIdentity,currentChildId,currentChildName,identityShowName,studentNo,phoneNumber,stageList,academicGrowth,searchStudentNameGradeId,eduGroupCompanyId,schoolId} |

### 互动抢答

`ai.yungu.org/quiz-game/quiz` — 2 个接口

| 方法 | 接口 | 关键返回字段 |
| --- | --- | --- |
| GET | `ai` `/agent-max/api/saas-proxy/task.yungu.org/api/currentUser` | {name,enName,avatar,userId,identify,identifies,currentIdentity,childrenInfoList,currentChildId,currentChildName,identityShowName,studentNo,phoneNumber,sex,email,grade} |
| POST | `ai` `/agent-max/api/saas-proxy/task.yungu.org/api/quiz/list` | {pageSize,pageNum,total,data} |

### 我的选课

`task.yungu.org/#/courseSelection` — 5 个接口

| 方法 | 接口 | 关键返回字段 |
| --- | --- | --- |
| POST | `smart-scheduling` `/api/choose/studentListCourse` | {choosePlanList,pageCount,pageNum,total} |
| GET | `/api/appValueConfig` `?key=pcParentStudentConfig` | {schoolIds,layoutSwitch,userIds} |
| GET | `/api/currentIdentity` | {name,enName,avatar,userId,identify,identifies,currentIdentity,childrenInfoList,currentChildId,currentChildName,identityShowName,studentNo,phoneNumber,sex,email,grade} |
| GET | `/api/currentUser` | {name,enName,avatar,userId,identify,identifies,currentIdentity,childrenInfoList,currentChildId,currentChildName,identityShowName,studentNo,phoneNumber,sex,email,grade,stage,reviewExamAnalysisPower,classEvaluationIsPower,… |
| GET | `/api/messageCenter/count` | {totalRead,unreadTotal} |

### 学习中心

`library.yungu.org` — 1 个接口

| 方法 | 接口 | 关键返回字段 |
| --- | --- | --- |
| GET | `smart-scheduling` `/api/current/user` |  |

### 相册

`task.yungu.org/#/photo` — 4 个接口

| 方法 | 接口 | 关键返回字段 |
| --- | --- | --- |
| GET | `newphoto` `/api/photo/currentUser` | {ifLogin,status,msg,data} |
| GET | `newphoto` `/api/photo/getOfficialTagList` | {ifLogin,status,msg,data} |
| POST | `newphoto` `/api/photo/searchAlbumList` | {ifLogin,status,msg,data} |
| GET | `newphoto` `/api/photo/selectClass` | {ifLogin,status,msg,data} |

### 荣誉/素养（评价子域首页）

`evaluation.yungu.org` — 4 个接口

| 方法 | 接口 | 关键返回字段 |
| --- | --- | --- |
| GET | `evaluation` `/api/evaluation/criterion/list` | [{id,name,remark}] |
| GET | `evaluation` `/api/honor/applyHonorActivityList` | [{activityApplyId,activityApplyName,activityApplyEName,studyStage,studyStageName,studyStageEnName,status,statusName,startTime,endTime,type,typeName,managerIds,notes,standard,awardTime,semesterId,applyMinCount,applyMaxCou… |
| GET | `/evaluation/api/get/growthAimList` `?growthAimId=925&studentId=100000000001` |  |
| GET | `/evaluation/api/get/studentInfo` `?semesterId=491&studentId=100000000001` |  |

## M. 其他


### 学生详情页

`#/ 他人主页` — 11 个接口

| 方法 | 接口 | 关键返回字段 |
| --- | --- | --- |
| GET | `px.effirst.com` `/api/v1/jconfig` `?wpk-header=app%3Ddta_1_159782153%26tm%3D1792054516%26ud%3DREDACTED%26sver%3D1.2.9%26sign%3DREDACTED` |  |
| POST | `px.effirst.com` `/api/v1/jssdk/upload` `?wpk-header=app%3Ddta_1_159782153%26cp%3Dnone%26de%3D4%26seq%3D17920545178054%26tm%3D1792054517%26ud%3DREDACTED%26ver%3Dnull%26type%3Djsfsperf%26sver%3D1.2.9%26sign%3DREDACTED` |  |
| GET | `/api/messageCenter/count` | {totalRead,unreadTotal} |
| GET | `/evaluation/api/get/growthAimFeedback` `?growthAimId=925&studentId=100000000001` | null |
| GET | `/evaluation/api/get/growthAimList` `?growthAimId=925&studentId=100000000001` | {studentAimEditStatus,growthSettingListResponse,canSubmit} |
| GET | `/evaluation/api/get/studentInfo` `?semesterId=491&studentId=100000000001` | {studentUserId,studentNo,studentName,studentEName,userId,name,ename,userUUId,headPortrait,growthAimBeginDate,tutorHeadPortrait,teacherName,teacherCnName,teacherEnName,summaryTeacherId,summaryTeacherName,summaryTeacherCnN… |
| GET | `/evaluation/api/growthAim/aimList` `?studentId=100000000001&growthAimId=925` | [] |
| GET | `/evaluation/api/growthAim/allSemester` `?studentId=100000000001` | [{id,schoolYearId,name,ename,semesterId,semesterName,officialSemesterName,semesterAliasName,semesterEnName,semesterAliasEnName,ifCurrentSemester,stageList,growthAimId}] |
| GET | `/evaluation/api/growthAim/grade` | [{gradeId,grade,gradeName,gradeEname,groupInfoList}] |
| GET | `/evaluation/api/growthAim/selectFile` `?growthAimId=925&studentId=100000000001` | [] |
| GET | `/evaluation/api/schoolYear/semester` `?planType=1&studentId=100000000001` | [{id,name,ename,semesterResponseList}] |
---

## 4. 反查索引（接口 → 出现页面）

同一个接口常被多个页面共用（公共壳 / 行为记录 / 期末快照）。下面按接口列它出现过的页面。
| 方法 | 接口 | 出现页面 | 关键返回字段 |
| --- | --- | --- | --- |
| GET | `ai` `/agent-max/api/saas-proxy/task.yungu.org/api/currentUser` | 互动抢答 ai.yungu.org | {name,enName,avatar,userId,identify,identifies,currentIdentity,childrenInfoList,currentChildId,currentChildName,identity… |
| POST | `ai` `/agent-max/api/saas-proxy/task.yungu.org/api/quiz/list` | 互动抢答 ai.yungu.org | {pageSize,pageNum,total,data} |
| POST | `/api/achievement/result_wall` | 成长记录-PC全屏列表 / 成长记录-PC列表 / 成长记录-家长端全屏列表 / 成长记录-家长端列表 / 成长记录-教师移动列表 / 未来规划/选校单 / 记录/成长记录 | {pageSize,pageNum,total,data} |
| GET | `profile` `/api/activities/all/semester` | 校内外活动 profile.yungu.org | [{id,schoolYearId,name,ename,semesterId,semesterName,semesterAliasName,semesterEnName,semesterAliasEnName,semesterStart,… |
| GET | `profile` `/api/activity-v2/activities` | 校内外活动 profile.yungu.org | {page,pageSize,total,items} |
| GET | `profile` `/api/activity-v2/declarations` | 校内外活动 profile.yungu.org | {page,pageSize,total,items} |
| GET | `profile` `/api/activity-v2/results/mine` | 校内外活动 profile.yungu.org | [] |
| GET | `profile` `/api/activity-v2/types` | 校内外活动 profile.yungu.org | [{id,parentConfigId,configKind,typeCode,typeName,typeNameEn,stageScope,resultUnit,resultStep,resultValueMode,statisticsM… |
| POST | `leave` `/api/alarm` | 成长记录-统计导出 |  |
| GET | `/api/all/course/grades` | 听评课-新建教学反思 / 听评课-新建评价 |  |
| GET | `evaluation` `/api/all/semester` | 综合评价/成长画像 | [{id,schoolYearId,name,ename,semesterId,semesterName,officialSemesterName,semesterAliasName,semesterEnName,semesterAlias… |
| GET | `/api/appValueConfig` | init / 任务页 首页 / 升学-面谈记录 / 听评课-新建评价 / 周计划-周计划列表 / 学习/我的课程 / 我的选课 / 课程详情 /attendCourseDetail | {schoolIds,layoutSwitch,userIds} |
| GET | `/api/board/getYearAndSemesterList` | 任务/任务统计 | [{semesterId,semesterName,semesterEnName,startTime,endTime,startTimeLong,endTimeLong,current,schoolYearId}] |
| GET | `/api/board/habitEvaluationPlanList` | 好习惯与服务登记 |  |
| GET | `/api/capture/findTreeView` | 成长记录-PC全屏列表 / 成长记录-PC列表 / 成长记录-家长端全屏列表 / 成长记录-家长端列表 / 记录 / 记录/成长记录 | [{id,name,description,remark,level,enable,treeViewResponseModels}] |
| GET | `/api/capture/getTypeWork` | 成长记录-PC全屏列表 / 成长记录-PC列表 / 成长记录-家长端全屏列表 / 成长记录-家长端列表 / 记录 / 记录/成长记录 | [{typeWorkParentId,typeOfWorkId,typeWorkName,markTypeOfWork,typeWorkEname,label}] |
| GET | `/api/capture/selectAllRegularLabel` | 成长记录-PC全屏列表 / 成长记录-PC列表 / 成长记录-家长端全屏列表 / 成长记录-家长端列表 / 记录 / 记录/成长记录 | [{id,createUser,createIdentity,indicatorId,labelName,labelEnName,deleted,remark,createTime,modifyTime,regularCount,eduGr… |
| GET | `evaluation` `/api/card_list` | 综合评价/成长画像 | {stage,pageNo,identity,pageSize,list,totalCount,isPower,ifAdmin} |
| POST | `smart-scheduling` `/api/choose/studentListCourse` | 我的选课 | {choosePlanList,pageCount,pageNum,total} |
| GET | `/api/course/listCoursesBySemId` | 任务 / 任务页 已提交tab / 听评课-听课记录列表 / 听评课-教学反思 | [{courseId,courseName,courseEnName,coursePicture,subjectIcon,subjectColor,suitGradeName,suitGradeList,suitSujectList,sch… |
| GET | `/api/course/taskPublishs` | init / 课堂2.0 / 课堂2.0 课次 / 课堂内 点 退出课堂 / 错题集 | {pageSize,pageNum,total,data} |
| GET | `smart-scheduling` `/api/current/user` | 学习中心 library |  |
| GET | `/api/current/user/identity` | 成长记录-教师移动列表 |  |
| GET | `/api/currentIdentity` | 我的课程 / 我的选课 | {name,enName,avatar,userId,identify,identifies,currentIdentity,childrenInfoList,currentChildId,currentChildName,identity… |
| GET | `evaluation` `/api/currentUser` | 综合评价/素养进展 / 荣誉 evaluation.yungu.org | {name,avatar,userId,notifyCount,identify,currentIdentity,childrenInfoList,currentChildId,currentChildName,identityShowNa… |
| GET | `profile` `/api/currentUser` | 校内外活动 profile.yungu.org | {name,avatar,userId,identifies,currentIdentity,currentChildId,currentChildName,identityShowName,studentNo,phoneNumber,st… |
| GET | `/api/currentUser` | init / 任务页 已提交tab / 任务页 首页 / 升学-成绩单 / 升学-数据分析 / 升学-文书 / 升学-标化考试 / 升学-面谈记录 / 听评课-听课记录列表 / 听评课-新建评价 / 学习/我的课程 / 我的选课 / 点 开始上课 / 点击某课次 0910费孝通 / 课堂内 点 退出课堂 / 课程详情 /attendCourseDetail / 错题集 | {name,enName,avatar,userId,identify,identifies,currentIdentity,childrenInfoList,currentChildId,currentChildName,identity… |
| GET | `evaluation` `/api/current_user` | 综合评价/成长画像 | {name,avatar,userId,notifyCount,identify,currentIdentity,childrenInfoList,currentChildId,currentChildName,identityShowNa… |
| GET | `evaluation` `/api/defence/defencePlanList` | 综合评价/素养答辩 | [] |
| GET | `/api/demoExport` | 成长记录-统计导出 |  |
| GET | `/api/draft/allSimpleDraft` | 成长记录-草稿箱 |  |
| GET | `/api/enrolmentPlan/acl` | 升学-X 档案 / 升学-专业分类设置 / 升学-基础设置 / 升学-学生列表 / 升学-指导设置 / 升学-数据分析 / 升学-文书 / 升学-文件分类设置 / 升学-标化考试 / 升学-校友去向 / 升学-申请记录 / 升学-选校单 / 升学-院校库 / 升学-院校来访记录 / 未来规划/选校单 | {overview,enrolmentPrepare} |
| GET | `/api/enrolmentPlan/alreadyStages` | 升学-基础设置 |  |
| POST | `/api/enrolmentPlan/applicationEssayList` | 升学-文书 |  |
| GET | `/api/enrolmentPlan/applicationEssayPlatformList` | 升学-文书 |  |
| GET | `/api/enrolmentPlan/applicationEssayStatusEnum` | 升学-文书 |  |
| GET | `/api/enrolmentPlan/applicationEssayStudentList` | 升学-文书 |  |
| POST | `/api/enrolmentPlan/applicationEssayTabCount` | 升学-文书 |  |
| GET | `/api/enrolmentPlan/applicationEssayTypeList` | 升学-文书 |  |
| GET | `/api/enrolmentPlan/baseWriteTemplateInfo` | 升学-选校单 / 未来规划/选校单 | {setStatus,list} |
| GET | `/api/enrolmentPlan/country` | 升学-选校单 / 升学-院校库 / 升学-院校来访记录 / 未来规划/选校单 | [{countryId,countryName,countryEnName,num}] |
| GET | `/api/enrolmentPlan/fileType/fileList` | 升学-X 档案 |  |
| GET | `/api/enrolmentPlan/fileType/infoList` | 升学-X 档案 |  |
| GET | `/api/enrolmentPlan/fileTypeList` | 升学-X 档案 |  |
| GET | `/api/enrolmentPlan/fileTypeListNum` | 升学-X 档案 |  |
| GET | `/api/enrolmentPlan/getPlanList` | 升学-成绩单 / 未来规划/成绩单 | [] |
| GET | `/api/enrolmentPlan/gradeList` | 升学-X 档案 / 升学-学生列表 / 升学-文书 / 升学-选校单 / 未来规划/选校单 | [{gradeId,stageId,name,gradeName,gradeEnName,currentPaperGradeStatus}] |
| GET | `/api/enrolmentPlan/groupList` | 升学-X 档案 / 升学-学生列表 / 升学-选校单 / 未来规划/选校单 | [{groupId,sort,groupName,groupEName,groupEnName,courseTeacherNames,scoreSectionAnalyseRow,studentList}] |
| GET | `/api/enrolmentPlan/permission` | 升学-成绩单 / 未来规划/成绩单 | boolean |
| GET | `/api/enrolmentPlan/possibilityType` | 升学-选校单 / 未来规划/选校单 | [{typeId,typeName,typeEnName,num,sort}] |
| GET | `/api/enrolmentPlan/schoolYearList` | 升学-文书 / 升学-选校单 / 未来规划/选校单 | [{schoolYearId,schoolYear,schoolYearName,schoolYearEnglishName,ifCurrentSchoolYear,semesterList,current}] |
| GET | `/api/enrolmentPlan/specialtyTypeList` | 升学-专业分类设置 / 升学-文书 / 升学-选校单 / 未来规划/选校单 | [{specialtyTypeId,specialtyTypeName,specialtyTypeEnName,sortNum,num,adminIds}] |
| GET | `/api/enrolmentPlan/studentInfo` | 升学-选校单 / 未来规划/选校单 | {studentUserId,studentName,studentEnName,avatar,avatarUrl,groupId,groupName,groupEnName,sex,enrolmentTutorList,planCount… |
| GET | `/api/enrolmentPlan/studentList` | 升学-学生列表 |  |
| GET | `/api/enrolmentPlan/targetSchoolByStudent` | 升学-选校单 / 未来规划/选校单 | {total,data,columnList,courseNameType,keyword,scholarshipCount,scholarshipInfo} |
| GET | `/api/enrolmentPlan/universityList` | 升学-选校单 / 升学-院校库 / 未来规划/选校单 | {total,data,columnList,courseNameType,keyword,scholarshipCount,scholarshipInfo} |
| POST | `/api/enrolmentPlan/visitRecordList` | 升学-院校来访记录 |  |
| GET | `evaluation` `/api/evaluation/criterion/list` | evaluation.yungu.org / 荣誉 evaluation.yungu.org | [{id,name,remark}] |
| GET | `evaluation` `/api/evaluation/getTemplateByCourseIdAndSemesterId` | 评价子域/素养成绩单 | {id,name,ename,semesterId,semesterName,schoolYearId,suitableStageList,suitableStageName,suitableScope,suitableGradeList,… |
| GET | `/api/evaluation/indicator/ifHighSchoolStudent` | 升学-标化考试 |  |
| GET | `evaluation` `/api/evaluation/scheme/ifViewPermissions` | 评价子域/素养成绩单 | number |
| GET | `evaluation` `/api/evidence/permissions` | 综合评价/素养进展 | boolean |
| GET | `/api/export/achievement/result/whiteList` | 成长记录-PC全屏列表 / 成长记录-PC列表 / 成长记录-家长端全屏列表 / 成长记录-家长端列表 / 记录 / 记录/成长记录 | boolean |
| GET | `/api/feedback/stageBySchool` | 升学-基础设置 |  |
| GET | `/api/file/preview` | 听评课-听课记录列表 / 点击某课次 0910费孝通 |  |
| GET | `/api/get/openLessonList` | 公开课 / 记录/成长记录 | {data,total} |
| GET | `/api/get/user/orgSchool` | 成长记录-教师移动列表 |  |
| GET | `/api/getActivity` | 点 开始上课 / 点击某课次 0910费孝通 / 课堂2.0 课次 / 课堂2.0/进入课次 / 课堂内 点 计划 | {id,unitId,name,studentVisible,startTime,startTimeStamp,endTime,endTimeStamp,teacherInfoResponses,coverFileUrl,editPermi… |
| GET | `/api/getAllSchool` | 成长记录-教师移动列表 |  |
| GET | `/api/getAllTasks` | 任务 / 任务页 已提交tab | {pageSize,pageNum,total,data} |
| GET | `/api/getAllTeachers` | 听评课-听课记录列表 / 听评课-听课评估 / 听评课-教学反思 / 听评课-新建听课记录 / 听评课-新建评价 |  |
| GET | `/api/getAllTeachersByOrg` | 升学-专业分类设置 / 升学-文书 |  |
| GET | `evaluation` `/api/getEvaluation` | 评价子域/素养成绩单 | null |
| GET | `evaluation` `/api/getEvaluationFrame` | 评价子域/素养成绩单 | {id,createTime,modifyTime,courseId,semesterId,bWeights,bScore,bHabit,evaluationCriterionId,totalScore,evaluationCategory… |
| GET | `/api/getLearningOverviewConfig` | 综合评价/学业进展 | [{code,name,ename,stage,enable,identityType,type,sort,courseEstimatedScoreList,externalEvaluationCriteriaList,sourceType… |
| GET | `/api/getMixedPublishDetail` | 点 开始上课 / 点击某课次 0910费孝通 / 课堂2.0 课次 / 课堂2.0/进入课次 | {courseId,courseName,taskTitle,taskContent,taskDescription,useTime,sendTime,endTime,mainTeachers,fileList,taskDescribe,t… |
| GET | `/api/getSemesterByYearId` | 历史课程 | [{id,yearId,schName,schEname,semId,semName,semEname,semesterType,ifCurrentSemester,ifHistorySemester,eduGroupCompanyId,s… |
| GET | `/api/getTaskDataCount` | 任务/任务统计 | {taskEveryDayCountList,taskSevenDayCountList} |
| GET | `/api/getTutorSchoolConfig` | 成长记录-PC全屏列表 / 成长记录-PC列表 |  |
| GET | `/api/getUnitStudent` | 点 开始上课 / 点击某课次 0910费孝通 / 课堂2.0 课次 / 课堂2.0/进入课次 | {id,semesterId,courseId,name,ename,startTime,endTime,startTimeStamp,endTimeStamp,status,orgId,studentVisible,activityRes… |
| GET | `/api/growthRecord/semesterList` | 成长记录-PC全屏列表 / 成长记录-PC列表 / 成长记录-家长端全屏列表 / 成长记录-家长端列表 / 记录 / 记录/成长记录 | [] |
| GET | `/api/home-school/new-version-gray` | 成长记录-PC全屏列表 / 成长记录-PC列表 / 成长记录-v4模板配置 / 成长记录-模板配置 / 成长记录-记录看板 / 成长记录-选择模板 |  |
| GET | `/api/home-school/templates` | 成长记录-v4模板配置 / 成长记录-模板配置 |  |
| GET | `/api/home-school/typeWorkList` | 成长记录-v4模板配置 / 成长记录-模板配置 |  |
| GET | `/api/homeSchool/getSchoolRoleList` | 升学-文书 |  |
| GET | `/api/homeSchool/selectTemplateList` | 成长记录-PC全屏列表 / 成长记录-PC列表 / 成长记录-选择模板 |  |
| GET | `/api/homeSchool/stageBySchool` | 成长记录-v4模板配置 / 成长记录-模板配置 |  |
| GET | `evaluation` `/api/honor/applyHonorActivityList` | evaluation.yungu.org / 荣誉 evaluation.yungu.org | [{activityApplyId,activityApplyName,activityApplyEName,studyStage,studyStageName,studyStageEnName,status,statusName,star… |
| GET | `evaluation` `/api/ifLockScore` | 评价子域/素养成绩单 | boolean |
| GET | `/api/ifTutorSchoolConfig` | 成长记录-PC全屏列表 / 成长记录-PC列表 |  |
| GET | `evaluation` `/api/indicator/listEvidence` | 综合评价/素养进展 | {pageSize,pageNum,total,data} |
| GET | `evaluation` `/api/indicator/listIndicator` | 综合评价/素养进展 | [{id,name,ename,description,descriptionEn,progress,levelName,color,remark,level,sort,enable,ifDisabled,status,earnedNum,… |
| GET | `/api/lesson/getReflectionOrRecordByLessonId` | 听评课-听课评估 / 听评课-新建听课记录 / 听评课-新建教学反思 |  |
| GET | `/api/lesson/lectureRecordAndTeachingReflection` | 听评课-听课评估 / 听评课-新建听课记录 |  |
| GET | `/api/list/all/subject` | 听评课-新建教学反思 / 听评课-新建评价 |  |
| GET | `/api/listCourseAndScoreBySemId` | 综合评价/学业进展 | [{courseId,courseName,score,scoreColor,scoreLevel,bScore,ifLevel,ifScore}] |
| GET | `/api/listLearningOverview` | 综合评价/学生行为 | [{courseId,courseName,semesterId,semesterName,status,difficultyFactor,attendanceRate,taskSubmissionRate,punctualitySubmi… |
| POST | `/api/listSchoolConfig` | 听评课-听课记录列表 / 听评课-教学反思 |  |
| GET | `/api/listUnitUnderCourseStudent` | init / 课堂2.0 / 课堂2.0 课次 / 课堂内 点 退出课堂 / 错题集 | [{id,semesterId,courseId,name,ename,startTime,endTime,startTimeStamp,endTimeStamp,status,orgId,studentVisible,activityRe… |
| GET | `/api/listYearAndSemester` | init / 任务 / 任务/任务统计 / 任务页 已提交tab / 勋章管理 / 听评课-听评课记录 / 听评课-听课记录列表 / 听评课-听课评估 / 听评课-教学反思 / 听评课-新建听课记录 / 听评课-新建教学反思 / 听评课-新建评价 / 周计划-教学计划 / 好习惯与服务登记 / 成长记录-PC全屏列表 / 成长记录-PC列表 / 成长记录-家长端全屏列表 / 成长记录-家长端列表 / 成长记录-教师移动列表 / 行为管理 / 课堂内 点 退出课堂 / 错题集 | [{id,yearId,schName,schEname,semId,semName,semEname,semesterType,ifCurrentSemester,ifHistorySemester,eduGroupCompanyId,s… |
| GET | `/api/messageCenter/count` | init / 任务页 首页 / 升学-面谈记录 / 听评课-新建评价 / 学习/我的课程 / 家长详情页 / 成长记录-PC全屏列表 / 成长记录-PC列表 / 成长记录-家长端全屏列表 / 成长记录-家长端列表 / 我的选课 / 消息通知 / 课程详情 /attendCourseDetail | {totalRead,unreadTotal} |
| GET | `/api/my/classroom/courses` | init / 课堂2.0 / 课堂2.0 课次 / 课堂内 点 退出课堂 / 错题集 | {pageSize,pageNum,total,data} |
| GET | `/api/my/courses` | 历史课程 | {pageSize,pageNum,total,data} |
| GET | `/api/my/currentCourses` | 任务 / 任务页 已提交tab / 听评课-新建教学反思 | {pageSize,pageNum,total,data} |
| GET | `/api/new/getStudentGroupList/pc` | 成长记录-记录看板 |  |
| POST | `/api/new/getTaskResultList` | 点 开始上课 / 点击某课次 0910费孝通 / 课堂2.0 课次 / 课堂2.0/进入课次 | {pageSize,pageNum,total,data} |
| GET | `/api/new/group/list/pc` | 勋章管理 / 周计划-周计划列表 / 周计划-教学计划 |  |
| GET | `/api/openLesson/listLessonOpenClassification` | 公开课 / 记录/成长记录 | [{type,name,ename,sort}] |
| GET | `/api/openLesson/options` | 公开课 / 听评课-听课记录列表 / 听评课-教学反思 / 记录/成长记录 | {subjectInfo,stageInfo,semesterInfo} |
| GET | `/api/openLesson/permission` | 听评课-听评课记录 |  |
| GET | `newphoto` `/api/photo/currentUser` | 相册 | {ifLogin,status,msg,data} |
| GET | `newphoto` `/api/photo/getOfficialTagList` | 相册 | {ifLogin,status,msg,data} |
| POST | `newphoto` `/api/photo/searchAlbumList` | 相册 | {ifLogin,status,msg,data} |
| GET | `newphoto` `/api/photo/selectClass` | 相册 | {ifLogin,status,msg,data} |
| GET | `/api/plan/checkUserIsDirectorOfTeaching` | 周计划-教学计划 |  |
| POST | `/api/plan/detail` | 周计划-周计划列表 |  |
| GET | `/api/plan/getOpenCourseStageList` | 周计划-周计划列表 |  |
| POST | `/api/plan/pageList` | 勋章管理 / 周计划-教学计划 |  |
| POST | `/api/plan/pageListPlanWeek` | 周计划-周计划列表 |  |
| GET | `evaluation` `/api/portrait/createPermission` | 综合评价/成长画像 | {isPower,canCreatePortrait} |
| GET | `evaluation` `/api/power/stageList` | 综合评价/成长画像 | [{stageId,stage,stageName,stageEname,subjectList,sort}] |
| GET | `/api/preview_file` | 公开课 / 日程/校历 / 记录/成长记录 |  |
| GET | `/api/question/level/list` | 评估练习/错题集 / 错题集 / 错题集首页 | [{code,levelName}] |
| GET | `/api/schoolYear` | init / 任务 / 任务页 已提交tab / 历史课程 / 成长记录-PC全屏列表 / 成长记录-PC列表 / 成长记录-家长端全屏列表 / 成长记录-家长端列表 / 记录/成长记录 / 课堂2.0 / 课堂内 点 退出课堂 / 错题集 | [{schoolYearId,schoolYear,schoolYearName,schoolYearEnglishName,ifCurrentSchoolYear,semesterList,current}] |
| GET | `evaluation` `/api/selectGroupInfo` | 评价子域/素养成绩单 | [] |
| GET | `evaluation` `/api/selectSemesterBySchoolId` | 评价子域/素养成绩单 | [{id,yearId,schName,schEname,semId,semName,semEname,ifCurrentSemester,ifHistorySemester,eduGroupCompanyId,schoolId,start… |
| GET | `/api/stage/list` | 听评课-新建教学反思 / 听评课-新建评价 / 自动指标日志 |  |
| GET | `/api/standardizedTest/listByStudent` | 升学-标化考试 |  |
| GET | `/api/standardizedTest/numByStudent` | 升学-标化考试 |  |
| GET | `/api/student/activity/visibility` | 课堂2.0 课次 / 课堂2.0/计划-学生资源 / 课堂内 点 计划 | {openLessonStatus,learnCaseVisible} |
| POST | `/api/student/getAchievementDetail` | 点 开始上课 / 点击某课次 0910费孝通 / 课堂2.0 课次 / 课堂2.0/进入课次 | {taskPublishId,taskUserRelationId,achievementStatus,evaluationItemResultResponse,feedback,fileModelList,permissionsOpera… |
| POST | `/api/student/getAchievementDetail/comment` | 点 开始上课 / 点击某课次 0910费孝通 / 课堂2.0 课次 / 课堂2.0/进入课次 | [] |
| POST | `/api/student/getAchievementDetail/fileList` | 点 开始上课 / 点击某课次 0910费孝通 / 课堂2.0 课次 / 课堂2.0/进入课次 | {taskPublishId,taskUserRelationId,achievementStatus,evaluationItemResultResponse,feedback,fileModelList,permissionsOpera… |
| GET | `/api/studentHomeworkCourseStatistics` | 任务/任务统计 | {stuId,teamId,taskPublishId,businessDefinitionsubmitStatus,stuName,stuEName,groupName,courseId,courseName,stuAvatar,subm… |
| GET | `/api/studentHomeworkCourses` | 任务/任务统计 | [{courseId,courseName,courseEnName}] |
| GET | `/api/studentInfoAndSubmissionRate` | 任务/任务统计 | {stuId,stuName,stuAvatar,sex,studentNo,groupName,gradeName,tutorName,attendanceRate,taskSubmissionRate,teacherConfirmRat… |
| GET | `/api/taskPublish/getTaskCountForStudent` | 任务 / 任务页 已提交tab | {todayCount,yesterdayCount,earlierCount,delayedCount,dueTodayCount,dueTomorrowCount,dueRecentlyCount,otherCount,dueUpdat… |
| GET | `/api/taskPublish/taskCalendar` | 任务/任务日历 | [{courseName,taskList}] |
| GET | `/api/taskRateSettings/resolve` | 任务/任务统计 / 综合评价/学业进展 | {stage,taskSubmissionRate,punctualitySubmissionRate,teacherConfirmRate} |
| GET | `/api/taskSubmissionRateGroupByCourse` | 任务/任务统计 | [{id,studentUserId,stage,semesterId,subjectId,courseId,courseName,courseEname,credit,difficultyFactor,status,attendanceR… |
| GET | `/api/template/list` | 成长记录-旧模板选择 |  |
| GET | `/api/template/listForStage` | 成长记录-记录看板 |  |
| GET | `/api/user/relation/acl` | 公开课 / 听评课-听评课记录 / 记录/成长记录 | {observe:evaluate:template:config,observe:analysis:admin:stage:permission,publish:quality:lesson,observe:evaluate:analys… |
| GET | `/api/user/relation/checkIfCanSetStructuredListen` | 听评课-听课记录列表 / 听评课-教学反思 |  |
| GET | `/api/user/relation/checkPublishDiagnosticLessonPermission` | 公开课 / 记录/成长记录 | boolean |
| GET | `/api/user/relation/grayFeatures` | 听评课-听评课记录 / 听评课-听课评估 / 听评课-新建听课记录 / 听评课-新建教学反思 / 听评课-新建评价 / 听评课-校级配置 / 听评课-评价表模板配置 |  |
| GET | `/api/user/relation/ifDirectorOfTeachingOrSubjectChief` | 听评课-听课记录列表 / 听评课-教学反思 |  |
| GET | `/api/user/relation/lessonList` | 听评课-听评课记录 |  |
| GET | `/api/user/relation/lessonListStatistics` | 听评课-听评课记录 |  |
| GET | `/api/user/relation/lessonSchoolConfig` | 公开课 / 听评课-听评课记录 / 听评课-听课评估 / 听评课-新建听课记录 / 听评课-校级配置 / 记录/成长记录 | {subjectScope,subjectIds,developmentalNameEn,promptEn,developmentalNameCn,promptCn,diagnosticNameEn,diagnosticNameCn,ena… |
| GET | `/api/user/relation/listenStatistics` | 听评课-听课记录列表 |  |
| GET | `/api/user/relation/listenSubjectList` | 听评课-听课记录列表 |  |
| GET | `/api/user/relation/myRecordList` | 听评课-听课记录列表 / 听评课-教学反思 |  |
| GET | `/api/user/relation/openLessonCalendar` | 听评课-听课记录列表 |  |
| GET | `/api/user/relation/openLessonList` | 听评课-听课记录列表 / 听评课-教学反思 |  |
| GET | `/api/user/relation/recordList` | 听评课-听课记录列表 / 听评课-教学反思 |  |
| GET | `/api/user/relation/semesterStatistics` | 听评课-听课记录列表 / 听评课-教学反思 |  |
| GET | `px.effirst.com` `/api/v1/jconfig` | 好习惯与服务登记 / 家长详情页 |  |
| POST | `px.effirst.com` `/api/v1/jssdk/upload` | 好习惯与服务登记 / 家长详情页 / 综合评价/成长画像 |  |
| GET | `/api/v2/wrong-questions/available-subjects` | 评估练习/错题集 / 错题集 / 错题集首页 | [] |
| GET | `/calendar/api/behaviorRecord/aiAssistant/enabled` | init / 任务/任务统计 / 学生行为分析 / 学生行为报告 / 学生行为详情 / 小组行为详情 / 成长记录-记录看板 / 班级行为分析 / 班级行为基础设置 / 班级行为报告 / 班级行为模板 / 班级行为详情 / 班级评比审批详情 / 综合评价/学生行为 / 自动记录规则 / 行为基础设置 / 行为管理 | boolean |
| GET | `/calendar/api/behaviorRecord/getOwnChildrenInfo` | 班级行为报告 / 班级行为模板 |  |
| GET | `/calendar/api/behaviorRecord/getUserSubject` | init / 任务/任务统计 / 综合评价/学生行为 / 行为管理 | [{id,name,enName,code,status,disable,sortNo,remark,eduGroupCompanyId,schoolId,relatedcCoursesNumber,keyWord,pageSize,pag… |
| GET | `/calendar/api/behaviorRecord/groupAnalyze` | 小组行为详情 |  |
| GET | `/calendar/api/behaviorRecord/listSubjectByStage` | 任务/任务统计 / 综合评价/学业进展 / 综合评价/学生行为 / 行为基础设置 / 行为管理 | [{id,name,enName,code,status,disable,sortNo,remark,eduGroupCompanyId,schoolId,relatedcCoursesNumber,keyWord,pageSize,pag… |
| GET | `/calendar/api/behaviorSku/listSku` | 兑换规则 |  |
| GET | `/calendar/api/behaviorSku/listSkuExchange` | 任务/任务统计 / 综合评价/学业进展 / 综合评价/学生行为 / 行为管理 | {count,cost,balance,pageNum,pageSize,total,recordList} |
| POST | `/calendar/api/classBehaviorRecord/allStu/behavior` | 小组行为详情 |  |
| GET | `/calendar/api/classBehaviorRecord/behavior/grade` | 班级行为报告 / 班级行为模板 |  |
| POST | `/calendar/api/current/user` | 日程 / 日程/校历 / 日程页 | {name,avatar,userId,identify,identifies,currentIdentity,currentChildId,currentChildName,identityShowName,studentNo,phone… |
| POST | `/calendar/api/exchange/count` | 任务/任务统计 / 综合评价/学业进展 / 综合评价/学生行为 / 行为管理 | {studentId,studentName,groupId,groupName,chiefTutorId,chiefTutorName,revokeCount,recordConfigScore,recordConfigSubjectSc… |
| GET | `/calendar/api/newBehaviorRecord/behavior/calculation/list` | 任务/任务统计 / 综合评价/学业进展 / 综合评价/学生行为 / 行为管理 | [] |
| GET | `/calendar/api/newBehaviorRecord/behavior/grade` | init / 任务/任务统计 / 勋章规则 / 综合评价/学生行为 / 行为管理 | [{stage,stageName,stageEnName,behaviorManagement,gradeList,groupList}] |
| GET | `/calendar/api/newBehaviorRecord/behavior/permission` | init / 任务/任务统计 / 综合评价/学生行为 / 行为管理 | {stage,behavior} |
| GET | `/calendar/api/newBehaviorRecord/checkConfigPermission` | init / 任务/任务统计 / 班级行为报告 / 班级行为模板 / 综合评价/学生行为 / 行为管理 | boolean |
| GET | `/calendar/api/newBehaviorRecord/checkStageConfigPermission` | init / 任务/任务统计 / 学生行为分析 / 班级行为分析 / 综合评价/学生行为 / 行为管理 | {behaviorManagement,punishment,showReviewEntry,showStudentRecordApproval,showCarbonCopy,studentScoreList,studentReportVi… |
| GET | `/calendar/api/newBehaviorRecord/earlyWarning/list` | 行为预警 |  |
| POST | `/calendar/api/newBehaviorRecord/earlyWarning/student/analysis` | 任务/任务统计 / 综合评价/学业进展 / 综合评价/学生行为 / 行为管理 | {overview,levelDistribution,revokeCompare,revokeTrendChart,topWarnings} |
| GET | `/calendar/api/newBehaviorRecord/listBadge` | 勋章规则 |  |
| GET | `/calendar/api/newBehaviorRecord/listBehavior` | init / 任务/任务统计 / 兑换规则 / 班级行为基础设置 / 统一评比规则 / 综合评价/学生行为 / 行为基础设置 / 行为管理 | [] |
| GET | `/calendar/api/newBehaviorRecord/listBehaviorAllUseType` | 任务/任务统计 / 学生行为详情 / 小组行为详情 / 班级行为详情 / 综合评价/学业进展 / 综合评价/学生行为 / 行为管理 | [{id,key,name,enName,usageEntryCode,stageList,type,score,level,sort,usageType,mergeCalculation,baseScore,includeCalculat… |
| GET | `/calendar/api/newBehaviorRecord/listBehaviorTree` | 任务/任务统计 / 学生行为分析 / 班级行为分析 / 综合评价/学业进展 / 综合评价/学生行为 / 行为管理 | {header,data} |
| GET | `/calendar/api/newBehaviorRecord/listStudentBadge` | 任务/任务统计 / 综合评价/学业进展 / 综合评价/学生行为 / 行为管理 | {userId,userName,userEnName,avatar,unionId,groupId,groupName,groupEnName,unlockedQuantity,lockedQuantity,modelList} |
| GET | `/calendar/api/newBehaviorRecord/listTag` | 学生行为分析 / 班级行为分析 / 行为预警 |  |
| GET | `/calendar/api/newBehaviorRecord/listTeacherInfo` | 学生行为分析 / 班级行为分析 / 行为预警 |  |
| POST | `/calendar/api/newBehaviorRecord/write/group` | init / 任务/任务统计 / 综合评价/学生行为 / 行为管理 | [{groupId,groupName,groupEnName,gradeId,gradeName,gradeEnName,stuGroupSort,myClass,chiefTutorClass}] |
| GET | `/calendar/api/personal/schdedule/templateForPc` | 日程页 |  |
| GET | `/calendar/api/rank/getSchoolConfig` | 任务/任务统计 / 兑换规则 / 勋章规则 / 学生行为分析 / 班级行为分析 / 班级行为基础设置 / 统一评比规则 / 综合评价/学业进展 / 综合评价/学生行为 / 自动指标日志 / 自动记录规则 / 行为基础设置 / 行为管理 / 行为预警 | {id,behaviorManagement,stage,module,studentBaseScore,studentRankScore,groupBaseScore,groupRankScore,collegeBaseScore,rea… |
| GET | `/calendar/api/rank/listRelatedBehavior` | 自动指标日志 |  |
| GET | `/calendar/api/search/grades` | 自动记录规则 |  |
| POST | `/calendar/api/statistics/allStu/behavior` | 任务/任务统计 / 学生行为详情 / 班级行为详情 / 综合评价/学业进展 / 综合评价/学生行为 / 行为管理 | {pageSize,pageNum,total,data,dynamicFiltersSupported} |
| POST | `/calendar/api/statistics/behaviorSummary/indicator/detail/batch` | 任务/任务统计 / 未来规划/选校单 / 综合评价/学生行为 / 行为管理 | {overall:755:0,overall:756:1,overall:757:2,overall:758:3,overall:759:4,overall:760:5} |
| POST | `/calendar/api/statistics/distributionChartDetails/activeBehavior` | 任务/任务统计 / 综合评价/学业进展 / 综合评价/学生行为 / 行为管理 | {behaviorBoardRankModel,behaviorRadarChartModel} |
| POST | `/calendar/api/statistics/distributionChartDetails/radar` | 任务/任务统计 / 综合评价/学业进展 / 综合评价/学生行为 / 行为管理 | {behaviorBoardRankModel,behaviorRadarChartModel} |
| GET | `/calendar/api/statistics/getTime` | 任务/任务统计 / 综合评价/学业进展 / 综合评价/学生行为 / 行为管理 | {startTime,endTime} |
| GET | `/calendar/api/statistics/group/analyze` | 班级行为详情 |  |
| GET | `/calendar/api/statistics/group/behaviorAnalyze` | 班级行为详情 |  |
| GET | `/calendar/api/statistics/group/chiefTutor` | 小组行为详情 / 班级行为详情 |  |
| GET | `/calendar/api/statistics/group/dayAnalyze` | 班级行为详情 |  |
| GET | `/calendar/api/statistics/stu/behaviorAnalyze` | 学生行为详情 |  |
| GET | `/calendar/api/statistics/stu/dayAnalyze` | 学生行为详情 |  |
| GET | `/calendar/api/statistics/stu/detail` | 任务/任务统计 / 学生行为详情 / 综合评价/学业进展 / 综合评价/学生行为 / 行为管理 | [{id,name,enName,unionId,avatar,groupNum,stuGroupName,stuGroupEnName,groupId,gradeId,sort,rank,lastRank,statisticsType,s… |
| GET | `/calendar/api/statistics/stu/tutor` | 任务/任务统计 / 学生行为详情 / 综合评价/学业进展 / 综合评价/学生行为 / 行为管理 | [{id,name,enName,unionId,sort,score,stage}] |
| POST | `/calendar/api/studentManagement/studentSearch` | 任务/任务统计 / 综合评价/学业进展 / 综合评价/学生行为 / 行为管理 | [{unionId,userId,studentName,studentEnName,groupName,groupId,groupEnName,gradeId,gradeName,gradeEnName,stuNo,number,stag… |
| GET | `/calendar/api/teaching/allStageGrade` | 日程/校历 | [{id,stageName,stageEname,stage,grades}] |
| GET | `/course/api/listAllOrgTeachers` | 日程/校历 | [{avatar,enName,id,name,orgFlag,spelling}] |
| GET | `/course/api/role/baseTag/roleList` | 行为基础设置 |  |
| GET | `/course/api/schoolCalendar/calendarCard/show` | 日程/校历 | {cardList,targetModelVersion,type,version} |
| GET | `/course/api/schoolCalendar/checkPermission` | 日程/校历 | boolean |
| GET | `/course/api/schoolCalendar/showConfig` | 日程/校历 | {configUuid,createTime,createUserId,deleted,eduGroupcompanyId,endMonth,id,language,managerUserIds,modifyTime,outSchoolPi… |
| GET | `/course/api/schoolCalendar/showDetail` | 日程/校历 | [] |
| GET | `/course/api/schoolYear/listSchoolYear` | 行为基础设置 |  |
| GET | `/course/api/selectBySchoolIdAllSemester` | 日程/校历 | [{current,eduGroupCompanyId,ename,endTime,id,name,officialSemesterName,schoolId,schoolYearEname,schoolYearId,schoolYearN… |
| GET | `/course/api/semesterWeekDetailList` | 日程/校历 | [{eduGroupCompanyId,endDate,endTime,frequency,id,schoolId,schoolYearId,semesterId,stage,startDate,startTime,weekNumber}] |
| GET | `/evaluation/api/get/growthAimFeedback` | 公共详情页 / 学生详情页 / 目标 | null |
| GET | `/evaluation/api/get/growthAimList` | evaluation.yungu.org / 公共详情页 / 学生详情页 / 目标 | {studentAimEditStatus,growthSettingListResponse,canSubmit} |
| GET | `/evaluation/api/get/studentInfo` | evaluation.yungu.org / 公共详情页 / 学生详情页 / 目标 | {studentUserId,studentNo,studentName,studentEName,userId,name,ename,userUUId,headPortrait,growthAimBeginDate,tutorHeadPo… |
| GET | `/evaluation/api/growthAim/aimList` | 公共详情页 / 学生详情页 / 目标 | [] |
| GET | `/evaluation/api/growthAim/allSemester` | 学生详情页 / 目标 / 目标详情 | [{id,schoolYearId,name,ename,semesterId,semesterName,officialSemesterName,semesterAliasName,semesterEnName,semesterAlias… |
| GET | `/evaluation/api/growthAim/grade` | 学生详情页 / 目标 / 目标详情 | [{gradeId,grade,gradeName,gradeEname,groupInfoList}] |
| GET | `/evaluation/api/growthAim/selectFile` | 公共详情页 / 学生详情页 / 目标 | [] |
| GET | `/evaluation/api/ifShowLearningOverview` | 综合评价/学业进展 | number |
| GET | `/evaluation/api/schoolYear/semester` | 公共详情页 / 学生详情页 / 目标 / 目标详情 | [{id,name,ename,semesterResponseList}] |
| POST | `/message/api/messageCenter/v2/page` | init / 消息通知 / 消息通知首页 / 课堂2.0 / 课堂内 点 退出课堂 / 错题集 | {pageSize,pageNum,total,data} |
| GET | `evaluation` `/task/api/enrolmentPlan/findScoreReportList` | 综合评价/素养成绩单 | [] |
---

## 5. 采集视角：哪些页面值得抓、抓成什么

「抓云谷的所有东西」在工程上要分两层：**只读的数据快照**（可自动化）和**写操作**（不做）。
下面按页面给采集建议。默认落进 workdash vault → 进 gbrain。

| 优先级 | 页面 | 主要读接口 | 建议落地形式 |
| --- | --- | --- | --- |
| ★★★ | 学习 / 云谷课堂 2.0 · 课次 | `/api/listUnitUnderCourseStudent`、`/api/student/unit/lessonTeachingSteps`、`/api/getMixedPublishDetail`、`/api/new/getTaskResultList` | **已接入**（`yungu-courseware`）：课件文件 + 每课 `课件.md` |
| ★★★ | 任务（我的任务 / 任务统计） | `/api/getAllTasks`、`/api/course/taskPublishs`、`/api/taskPublish/getTaskCountForStudent` | 作业快照（既有 `yungu_list_tasks` 等）+ **任务增强快照**（`yungu-snapshot`） |
| ★★☆ | 记录（成长记录） | `/api/achievement/result_wall`、`/api/capture/*` | **已接入**（`yungu-snapshot` 的 `growth` 板块）：指标树 / 记录类型 / 标签 / 学期 |
| ★★☆ | 综合评价·学生行为 | `/calendar/api/newBehaviorRecord/listBehaviorAllUseType`、`/calendar/api/statistics/stu/detail` | **已接入**（`yungu-snapshot` 的 `evaluation` 板块）：行为类型 / 勋章 / 行为树 / 导师评分 |
| ★★☆ | 综合评价·素养进展 / 成绩单 | `evaluation.yungu.org/api/indicator/listEvidence`、`/api/indicator/listIndicator` | **已接入**（`yungu-snapshot` 的 `evaluation` 板块的 evaluation 子域部分：素养卡片 / 评价维度 / 学段 / 荣誉活动） |
| ★★☆ | 未来规划（选校单 / 标化 / 文书） | `/api/furtherEducationPlanning/*`、`/task/api/enrolmentPlan/findScoreReportList` | **已接入**（`yungu-snapshot` 的 `future` 板块）：选校单 / 学籍 / 标化 / 档案 |
| ★☆☆ | 目标 | `/api/target/*` | 目标进度 |
| ★☆☆ | 评估练习·错题集 | 错题集接口（见下表） | 错题快照 |
| ★☆☆ | 日程 / 校历 | `/calendar/*`、`/api/board/getYearAndSemesterList` | 日程快照（既有 `yungu_get_schedule`） |
| ★☆☆ | 工具箱子应用 | `evaluation` / `profile` / `ai` / `smart-scheduling` / `newphoto` | **已接入**：`yungu_api_get` 支持 `domain` 参数（task / evaluation / profile / ai / smart-scheduling / newphoto / leave），同一 SESSION cookie 直连子域 |
| ✖ | 学生卡挂失 / 证明开具 / AP 报名 | 钉钉宜搭 / 独立子路径 | 只读不可靠，按人工处理 |

**跨域采集的工程前提（已完成）**：`yungu_api_get` 现在带 `domain` 参数，可打到
`evaluation.` / `profile.` / `ai.` / `smart-scheduling.` / `newphoto.` / `leave.`
这些共享同一 `SESSION` cookie 的子域（实现见 `lib/yungu/domains.js` + `lib/yungu/apiAccess.js`；
域名也在闸门里，未知域名一律拒绝）。`yungu-snapshot` 来源据此把
综合评价（评价子域）那一块也一起抓了。

---

## 6. 与三个工具 / 抓取来源的关系

| 工具 / 来源 | 打到的接口 | 覆盖本表哪部分 |
| --- | --- | --- |
| `yungu_courseware_list` | `/api/my/currentCourses`、`/api/listUnitUnderCourseStudent`、`/api/student/unit/lessonTeachingSteps` | 学习 / 课堂 2.0 |
| `yungu_courseware_download` | 上述 + `/api/new_download_file?id=`（落 vault） | 学习 / 课堂 2.0（写本地） |
| `yungu_api_get` | 任意云谷**读**接口（拒绝写）；`domain` 可切到 evaluation / profile / ai / smart-scheduling / newphoto / leave | 本表所有行（只读） |
| 抓取来源 `yungu-courseware` | 同 `yungu_courseware_*` | 学习 / 课堂 2.0，定时 |
| 抓取来源 `yungu-snapshot` | 成长记录 / 综合评价 / 未来规划 / 任务四组只读接口（含 evaluation 子域） | 记录、综合评价、未来规划、任务，定时；每板块一页 `yungu/<板块>/快照.md` |
| （既有）`yungu_list_tasks` / `yungu_get_task_context` / `yungu_read_attachment` / `yungu_get_submission` | 作业快照 | 任务 |
| （既有）`yungu_get_schedule` / `yungu_get_now` | 采集器快照 | 日程 |

写接口一律不碰：`yungu_api_get` 只发 GET，并按 `lib/yungu/apiAccess.js` 拒绝写路径
（云谷很多写操作**用 GET 实现**，如 `/api/deleteTask`、`/api/updateUnit`）。

---

## 7. 已知缺口 / 下一步

1. ~~**子应用域名未纳入读取器**（evaluation / profile / ai / smart-scheduling / newphoto）。~~
   已解决：`yungu_api_get` 支持 `domain`（`lib/yungu/domains.js`）。
2. **成长记录主列表 `/api/achievement/result_wall` 仍未接入**：它是 POST，且需要一个
   完整 DTO（`startTime`/`endTime` 是 epoch 毫秒；只给 pageNum/pageSize/stuId 会返回
   1008 系统异常）。GET 侧能抓的指标树/类型/标签/学期已由 `yungu-snapshot` 覆盖，
   记录正文待补齐请求体后再纳入。
3. **服务端渲染页面无 JSON 接口**：`library.yungu.org`（学习中心）抓 HTML 而非接口。
4. **第三方内嵌**：`px.effirst.com`（成长画像）走自己的 jssdk，接口与云端数据不透明。
5. **动态拼装路径**：bundle 目录抓不到的接口（如 `/api/student/getAchievementDetail`），
   只能靠实测或按前缀枚举补齐 —— 本表就是这类补齐的证据源。
6. **构建号会变**：`cdn-assets.yungu.org/task/<build>/index.js` 每次发版换号，
   静态目录要用最新 bundle 重扫。
7. **教师/家长身份页面**：本表是学生口径；换身份有另一套页面与权限，需要各自的
   `roleConfig` 才能完整。

### 复现方法（怎么自己再扫一遍）

```bash
# 1) 用会话 cookie 打开站点，逐页抓包（Playwright）
#    会话来自 ~/.yungu/session.json，cookie: SESSION=<sessionId>; cookie-language=cn
# 2) 抓每个页面的 response，记 method / url / 返回 content 的字段形状
# 3) 应用自身的导航树在首页 HTML 的 `const roleConfig = {...}`（第 2 节）
# 4) 主应用路由表可从 bundle 提取：path:"/x",name:"" ... "-<中文页名>"
#    本次抓到 107 条具名路由，见下表
```

---

## 8. 主应用具名路由全表（107 条）

bundle 里 `path:"/x"` + `name:"...-中文页名"` 的路由。**接口数**是该路由本次实测触发的
API 条数（0 = 该账号无权限 / 页面不加载数据 / 未渲染表格）。

| 路由 | 页面名 | 实测接口数 |
| --- | --- | --- |
| `#/addLessonEvaluation` | 听评课·新建评价 | 10 |
| `#/addListenRecord` | 听评课·新建听课记录 | 7 |
| `#/addTeachingReflection` | 听评课·新建教学反思 | 8 |
| `#/approvalDetail` | 行为审批详情 | 0 |
| `#/archives` | 成长记录·家长端列表 | 10 |
| `#/archivesBasicSetting` | 成长记录·旧模板详情配置 | 0 |
| `#/archivesFull` | 成长记录·家长端全屏列表 | 10 |
| `#/archivesInHomepage` | 成长记录·首页嵌入 | 0 |
| `#/archivesMobileInHomepage` | 成长记录·移动首页嵌入 | 0 |
| `#/archivesTemplate` | 成长记录·模板配置 | 5 |
| `#/archivesTemplate/new` | 成长记录·v4模板配置 | 5 |
| `#/archivesTemplate/new/detail` | 成长记录·v4模板详情配置 | 1 |
| `#/assessmentLevelStandards` | 听评课·评价等级标准 | 1 |
| `#/attendCourseDetail` | 课程详情 | 0 |
| `#/autoIndicatorLog` | 自动指标日志 | 4 |
| `#/autoRecord` | 自动记录规则 | 4 |
| `#/badgeList` | 学生勋章列表 | 0 |
| `#/badgeManagement` | 勋章管理 | 4 |
| `#/badgeRules` | 勋章规则 | 4 |
| `#/behavior/classDetail` | 班级行为详情 | 9 |
| `#/behavior/groupDetail` | 小组行为详情 | 7 |
| `#/behavior/studentDetail` | 学生行为详情 | 9 |
| `#/behaviorAnalysis` | 学生行为分析 | 7 |
| `#/behaviorBase` | 行为基础设置 | 7 |
| `#/behaviorReport` | 学生行为报告 | 1 |
| `#/cardDetail` | 成长记录·旧卡片详情 | 0 |
| `#/cardDetailNew` | 成长记录·旧卡片新详情 | 0 |
| `#/classBehaviorAnalysis` | 班级行为分析 | 7 |
| `#/classBehaviorApprovalDetail` | 班级评比审批详情 | 1 |
| `#/classBehaviorBase` | 班级行为基础设置 | 4 |
| `#/classBehaviorReport` | 班级行为报告 | 6 |
| `#/classDetail` | 班级明细 | 0 |
| `#/classEvalBatchEntry` | 班级评比批量录入 | 0 |
| `#/classTemplate` | 班级行为模板 | 6 |
| `#/classesDetail` | 班级行为明细 | 0 |
| `#/course` | 我的课程 | 2 |
| `#/courseNotes` | 听评课·听课记录列表 | 18 |
| `#/coursePublic` | 公开课 | 23 |
| `#/courseRatingRecord` | 听评课·听评课记录 | 8 |
| `#/coursehistory` | 历史课程 | 4 |
| `#/draft` | 成长记录·草稿 | 1 |
| `#/drafts` | 成长记录·草稿箱 | 2 |
| `#/earlyWarning` | 行为预警 | 5 |
| `#/editNewRecordDraft` | 成长记录·旧新版草稿填写 | 0 |
| `#/exChangePage` | 兑换页 | 0 |
| `#/exChangeRecord` | 兑换记录 | 0 |
| `#/exchangeList` | 兑换商品列表 | 0 |
| `#/exchangeRules` | 兑换规则 | 4 |
| `#/fillNewRecord` | 成长记录·旧新版填写 | 0 |
| `#/furtherEducationPlanning/academicRecords` | 升学·学业记录 | 0 |
| `#/furtherEducationPlanning/analytics` | 升学·数据分析 | 3 |
| `#/furtherEducationPlanning/applications` | 升学·申请记录 | 1 |
| `#/furtherEducationPlanning/communication/communicationRecords` | 升学·面谈记录 | 4 |
| `#/furtherEducationPlanning/communication/interviewAppointment` | 升学·面谈预约 | 0 |
| `#/furtherEducationPlanning/preparation/accounts` | 升学·申请账号 | 0 |
| `#/furtherEducationPlanning/preparation/activities` | 升学·活动 | 0 |
| `#/furtherEducationPlanning/preparation/essays` | 升学·文书 | 13 |
| `#/furtherEducationPlanning/preparation/honors` | 升学·荣誉 | 0 |
| `#/furtherEducationPlanning/preparation/letters` | 升学·推荐信 | 0 |
| `#/furtherEducationPlanning/preparation/personalStatement` | 升学·个人陈述 | 0 |
| `#/furtherEducationPlanning/preparation/testing` | 升学·标化考试 | 5 |
| `#/furtherEducationPlanning/preparation/xFile` | 升学·X 档案 | 7 |
| `#/furtherEducationPlanning/settings/baseSetting` | 升学·基础设置 | 3 |
| `#/furtherEducationPlanning/settings/fileCategory` | 升学·文件分类设置 | 1 |
| `#/furtherEducationPlanning/settings/guidance` | 升学·指导设置 | 1 |
| `#/furtherEducationPlanning/settings/professionalCategory` | 升学·专业分类设置 | 3 |
| `#/furtherEducationPlanning/shortlists` | 升学·选校单 | 11 |
| `#/furtherEducationPlanning/students` | 升学·学生列表 | 5 |
| `#/furtherEducationPlanning/transcript` | 升学·成绩单 | 3 |
| `#/furtherEducationPlanning/universities/alumni` | 升学·校友去向 | 1 |
| `#/furtherEducationPlanning/universities/universities` | 升学·院校库 | 4 |
| `#/furtherEducationPlanning/universities/visitRecords` | 升学·院校来访记录 | 3 |
| `#/furtherEducationPlanning/visitRecords` | 升学·来访记录 | 0 |
| `#/giftExchange` | 礼品兑换 | 0 |
| `#/growthRecord` | 成长记录·v4填写 | 0 |
| `#/growthRecordDetail` | 成长记录·v4详情 | 0 |
| `#/growthRecordDraft` | 成长记录·v4草稿填写 | 0 |
| `#/growthRecordTemplateSelect` | 成长记录·选择模板 | 3 |
| `#/kindergartenWeekPlan` | 周计划·教学计划 | 5 |
| `#/kindergartenWeekPlanDetail/1` | 周计划·周计划列表 | 6 |
| `#/lesson/detail` | 听评课·详情 | 0 |
| `#/lessonEvaluation` | 听评课·评价表填写 | 0 |
| `#/lessonListenRecordV3` | 听评课·听课记录 | 0 |
| `#/lessonSchoolConfig` | 听评课·校级配置 | 3 |
| `#/lessonSchoolConfigTemplate` | 听评课·评价表模板配置 | 2 |
| `#/listenAssessment` | 听评课·听课评估 | 7 |
| `#/newArchives` | 成长记录·PC列表 | 14 |
| `#/newArchivesFull` | 成长记录·PC全屏列表 | 14 |
| `#/parentTargetDetail` | 家长详情页 | 9 |
| `#/recordActivity` | 成长记录·教师移动列表 | 6 |
| `#/recordActivityDetail` | 成长记录·旧移动详情 | 0 |
| `#/recordActivityTemplate` | 成长记录·旧模板选择 | 2 |
| `#/recordBoard` | 成长记录·记录看板 | 5 |
| `#/recordDetail` | 成长记录·旧新版详情 | 0 |
| `#/reportPush` | 报告推送设置 | 0 |
| `#/setRatingRelation` | 好习惯与服务登记 | 8 |
| `#/station/notice` | 消息通知 | 2 |
| `#/statisticsExport` | 成长记录·统计导出 | 3 |
| `#/studentTargetDetail` | 学生详情页 | 19 |
| `#/studentTemplate` | 行为管理 | 28 |
| `#/targetDetail` | 公共详情页 | 7 |
| `#/teacherTargetDetail` | 教师详情页 | 0 |
| `#/teachingPlan` | 教学方案 | 0 |
| `#/teachingReflect` | 听评课·教学反思 | 12 |
| `#/unifiedRules` | 统一评比规则 | 3 |
| `#/unitDetail` | 学生端单元 & 学习活动详情 | 0 |
| `#/unitPlanDetail` | 单元计划 | 0 |

---

> 证据留档（本次抓包原始数据，未随仓库提交）：
> `/tmp/opencode/master.json`（页面↔接口↔返回字段汇总，278 条）、
> `page-shapes*.json`、`subdomain-hits.json`、`route-crawl.json`、`routes.tsv`。
