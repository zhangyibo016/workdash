/**
 * Meeting/lesson taxonomy used at note-assembly time.
 *
 * The goal is to write one canonical set of frontmatter fields when a meeting
 * or class recording is transcribed, instead of fixing them later with SQL:
 *
 *   category      学科课程 | CCA | 课后辅导 | 班级事务 | 升学指导 | 生活管理 | 其他
 *   subject       学科，例如“数学”；只对 category=学科课程 有值
 *   course        具体课程/课程文件夹，例如“荣誉预备微积分-G10-I”
 *   meeting_kind  课堂纪要 | 讲座 | 任务会议 | 其他（仅 meeting 页）
 *
 * `Subject` / `Attendees` 继续写，兼容旧页面和 WorkDash 的旧读取逻辑；
 * 新逻辑只依赖小写字段。GBrain 会把小写 `attendees` 自动抽成 attended 边。
 */

export const TAXONOMY_VERSION = 1;

export const CATEGORY = {
  SUBJECT: '学科课程',
  CCA: 'CCA',
  TUTORING: '课后辅导',
  CLASS: '班级事务',
  COLLEGE: '升学指导',
  LIFE: '生活管理',
  OTHER: '其他',
};

export const MEETING_KIND = {
  CLASSROOM: '课堂纪要',
  LECTURE: '讲座',
  TASK: '任务会议',
  OTHER: '其他',
};

export const CATEGORIES = Object.values(CATEGORY);
export const MEETING_KINDS = Object.values(MEETING_KIND);

/**
 * Course families seen in the timetable / Class Summary folders.
 *
 * `aliases` are course-name variants, not subject aliases. They are written to
 * `course_aliases` so later normalization can match “预备微积分” and
 * “荣誉预备微积分1” to the same course without guessing from a prefix.
 */
const COURSE_FAMILIES = [
  {
    key: 'math',
    subject: '数学',
    slug: 'concepts/subject-math',
    course: '荣誉预备微积分-G10-I',
    aliases: [
      '预备微积分',
      '荣誉预备微积分',
      '荣誉预备微积分1',
      '荣誉预备微积分 G10 I',
      'Honors Pre-Calculus',
    ],
    patterns: ['荣誉预备微积分', '预备微积分', 'Honors Pre-Calculus'],
  },
  {
    key: 'english',
    subject: '英语',
    slug: 'concepts/subject-english',
    course: 'S-Academic-English-1-I',
    aliases: [
      'S Academic English 1',
      'S Academic English 1 I',
      'Academic English',
    ],
    patterns: ['S-Academic-English', 'S Academic English', 'Academic English'],
  },
  {
    key: 'physics',
    subject: '物理',
    slug: 'concepts/subject-physics',
    course: '荣誉物理-I',
    aliases: ['荣誉物理 I', '荣誉物理'],
    patterns: ['荣誉物理', '物理'],
  },
  {
    key: 'chinese',
    subject: '语文',
    slug: 'concepts/subject-chinese',
    course: '语文-I',
    aliases: ['语文 I', '语文'],
    patterns: ['语文'],
  },
  {
    key: 'global-understanding',
    subject: '全球理解',
    slug: 'concepts/subject-global-understanding',
    course: '荣誉全球理解研究：历史、地理与社会-I',
    aliases: ['荣誉全球理解研究：历史、地理与社会 I', '全球理解'],
    patterns: ['全球理解'],
  },
  {
    key: 'ai-modeling',
    subject: 'AI建模',
    slug: 'concepts/subject-ai-modeling',
    course: '大学AI建模与算法-I',
    aliases: ['大学AI建模与算法 I', 'AI建模', 'AI 建模'],
    patterns: ['AI建模', 'AI 建模', '建模与算法'],
  },
  {
    key: 'software-engineering',
    subject: '软件工程',
    slug: 'concepts/subject-software-engineering',
    course: '大学软件工程-I',
    aliases: ['大学软件工程 I', '软件工程'],
    patterns: ['软件工程'],
  },
  {
    key: 'design',
    subject: '设计',
    slug: 'concepts/subject-design',
    course: '设计-I',
    aliases: ['设计 I', '设计'],
    patterns: ['设计'],
  },
  {
    key: 'pe',
    subject: '体育',
    slug: 'concepts/subject-pe',
    course: '体育-I',
    aliases: ['体育 I', '体育'],
    patterns: ['体育'],
  },
];

/**
 * Non-academic course names. These are checked before COURSE_FAMILIES because
 * “English Win time” also contains “English”, but is a CCA rather than an
 * academic English course.
 */
const NON_ACADEMIC_RULES = [
  {
    category: CATEGORY.CCA,
    patterns: [
      'win time',
      '计算机社',
      '社团',
      'CCA',
      'training camp',
      '夏令营',
      '冬令营',
      '科研营',
    ],
  },
  {
    category: CATEGORY.TUTORING,
    patterns: ['督导', 'tutoring', 'tutorial'],
  },
  {
    category: CATEGORY.CLASS,
    patterns: ['英语班', '班会', '班级事务', '栖云 G10', '栖云G10'],
  },
  {
    category: CATEGORY.COLLEGE,
    patterns: [
      '升学',
      '未来规划',
      'college counseling',
      'career',
      'study abroad',
      'college planning',
      'university planning',
      'college admissions',
    ],
  },
  {
    category: CATEGORY.LIFE,
    patterns: ['寄宿', '晚自习', '宿舍', '生活管理'],
  },
  {
    category: CATEGORY.OTHER,
    patterns: ['听力', 'listening'],
  },
];

const TASK_MEETING_PATTERNS = [
  'sync',
  'standup',
  'review',
  'planning',
  'briefing',
  'brief',
  'mentoring',
  'discussion',
  'guidance',
  'retro',
  '1:1',
  '会议',
  '讨论',
  '同步',
  '复盘',
  '规划',
  '沟通',
];

const LECTURE_PATTERNS = [
  'lecture',
  'talk',
  'sharing',
  'seminar',
  'presentation',
  'info session',
  '讲座',
  '分享会',
];

/**
 * Titles that are clearly a class record even when the note was created in
 * meeting mode. This deliberately infers only the category (`学科课程`), not a
 * subject: a meeting called “Math Lecture” must not become a math course.
 */
const ACADEMIC_TOPIC_PATTERNS = [
  'lesson',
  'classroom',
  'reading lesson',
  'vocabulary lesson',
  'grammar lesson',
  'writing lesson',
  'ielts',
  'toefl',
  '课程',
  '课堂',
  '乡土中国',
  '差序格局',
  '礼治秩序',
  'numpy',
  'pandas',
  'machine learning',
  'ai modeling',
  '人工智能建模',
  '全球理解',
  'global understanding',
  '微积分',
  'calculus',
];

export function normalizeTaxonomyKey(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/[\s\-_./·:：()（）]/g, '');
}

function includesPattern(text, pattern) {
  return normalizeTaxonomyKey(text).includes(normalizeTaxonomyKey(pattern));
}

function familyForCourse(course) {
  if (!course) return null;
  return (
    COURSE_FAMILIES.find((family) =>
      family.patterns.some((pattern) => includesPattern(course, pattern)),
    ) || null
  );
}

function nonAcademicCategory(course) {
  if (!course) return null;
  const rule = NON_ACADEMIC_RULES.find((item) =>
    item.patterns.some((pattern) => includesPattern(course, pattern)),
  );
  return rule?.category || null;
}

function isAcademicTopic(topic) {
  if (!topic) return false;
  return ACADEMIC_TOPIC_PATTERNS.some((pattern) =>
    includesPattern(topic, pattern),
  );
}

/**
 * Classify a course folder / timetable name.
 *
 * Academic courses get `subject` + `course`; CCA / tutoring / listening /
 * class affairs get only `category`, so they never appear under a subject
 * filter such as “英语”.
 */
export function classifyCourse(course) {
  const raw = String(course ?? '').trim();
  if (!raw) {
    return {
      category: CATEGORY.OTHER,
      subject: '',
      course: '',
      courseAliases: [],
      subjectSlug: null,
      needsReview: true,
      taxonomyVersion: TAXONOMY_VERSION,
    };
  }

  const nonAcademic = nonAcademicCategory(raw);
  if (nonAcademic) {
    return {
      category: nonAcademic,
      subject: '',
      course: raw,
      courseAliases: [],
      subjectSlug: null,
      needsReview: false,
      taxonomyVersion: TAXONOMY_VERSION,
    };
  }

  const family = familyForCourse(raw);
  if (family) {
    return {
      category: CATEGORY.SUBJECT,
      subject: family.subject,
      course: family.course,
      courseAliases: family.aliases,
      subjectSlug: family.slug,
      needsReview: false,
      taxonomyVersion: TAXONOMY_VERSION,
    };
  }

  // A course folder exists but has no reviewed subject mapping. Keep the raw
  // course name and flag it, rather than inventing a subject.
  return {
    category: CATEGORY.OTHER,
    subject: '',
    course: raw,
    courseAliases: [],
    subjectSlug: null,
    needsReview: true,
    taxonomyVersion: TAXONOMY_VERSION,
  };
}

/**
 * Infer the four-way meeting kind. This is deliberately conservative: course
 * notes are classroom records; lecture/task keywords are strong; everything
 * else stays “其他” instead of being forced into a project or subject.
 */
export function inferMeetingKind({
  courseMode = false,
  meetingType = '',
  topic = '',
  project = '',
  actionItems = [],
  decisions = [],
} = {}) {
  if (courseMode) return MEETING_KIND.CLASSROOM;

  const text = `${meetingType} ${topic}`;
  if (
    ['lesson', 'classroom', 'tutorial', '课程', '课堂'].some((pattern) =>
      includesPattern(text, pattern),
    )
  ) {
    return MEETING_KIND.CLASSROOM;
  }
  if (LECTURE_PATTERNS.some((pattern) => includesPattern(text, pattern))) {
    return MEETING_KIND.LECTURE;
  }

  if (
    project ||
    (Array.isArray(actionItems) && actionItems.length > 0) ||
    (Array.isArray(decisions) && decisions.length > 0) ||
    TASK_MEETING_PATTERNS.some((pattern) => includesPattern(text, pattern))
  ) {
    return MEETING_KIND.TASK;
  }

  return MEETING_KIND.OTHER;
}

/**
 * One call used by the note assembler.
 *
 * For a course note (`courseMode`), returns academic subject/course metadata
 * or the non-academic category. For a meeting, returns `meeting_kind` and a
 * best-effort category from the topic; meetings never get a fake subject.
 */
export function classifyMeetingNote({
  courseMode = false,
  course = '',
  meetingType = '',
  topic = '',
  project = '',
  actionItems = [],
  decisions = [],
} = {}) {
  if (courseMode) {
    const classification = classifyCourse(course);
    return {
      ...classification,
      meetingKind: null,
    };
  }

  const meetingKind = inferMeetingKind({
    courseMode,
    meetingType,
    topic,
    project,
    actionItems,
    decisions,
  });

  // Prefer an explicit non-academic rule (CCA / college guidance / tutoring).
  // For everything else, a strong title signal may still identify a class
  // record. That only sets `category`; meetings never get a guessed subject.
  const topicCategory = nonAcademicCategory(topic);
  const academicTopic = isAcademicTopic(topic);
  const category =
    topicCategory && topicCategory !== CATEGORY.TUTORING
      ? topicCategory
      : academicTopic
        ? CATEGORY.SUBJECT
        : topicCategory || CATEGORY.OTHER;

  return {
    category,
    subject: '',
    course: '',
    courseAliases: [],
    subjectSlug: null,
    needsReview: category === CATEGORY.SUBJECT,
    meetingKind,
    taxonomyVersion: TAXONOMY_VERSION,
  };
}
