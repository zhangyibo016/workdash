import test from 'node:test';
import assert from 'node:assert/strict';
import {
  COURSEWARE_ROOT,
  cleanName,
  coursewareFolder,
  coursewareNotePath,
  flattenCoursewareFiles,
} from './courseware.js';

test('cleanName turns a course name into a link-safe folder name', () => {
  assert.equal(cleanName('语文 I'), '语文-I');
  assert.equal(cleanName('荣誉全球理解研究：历史、地理与社会 I'), '荣誉全球理解研究：历史、地理与社会-I');
  // Brackets and slashes would break a Markdown link or a path; they collapse
  // into single dashes rather than surviving.
  assert.equal(cleanName('A/B (C) [D]'), 'A-B-C-D');
  assert.equal(cleanName('   '), '');
  assert.equal(cleanName(null), '');
});

test('courseware layout is yungu/<课程>/课件 and yungu/<课程>/课件.md', () => {
  assert.equal(COURSEWARE_ROOT, 'yungu');
  assert.equal(coursewareFolder('语文 I'), 'yungu/语文-I/课件');
  assert.equal(coursewareNotePath('语文 I'), 'yungu/语文-I/课件.md');
  // A missing name still needs a folder, not a void.
  assert.equal(coursewareFolder(''), 'yungu/未分类/课件');
  assert.equal(coursewareNotePath(undefined), 'yungu/未分类/课件.md');
});

test('flattenCoursewareFiles pulls fileModelList out of teaching steps', () => {
  const lessons = [
    {
      lessonId: 188702,
      lessonName: '0907本学期课程介绍',
      teachingSteps: {
        elementContent: [
          {
            title: '语文作业：纸质作业转换指南',
            fileModelList: [
              {
                fileId: 10894438,
                fileName: '扫描操作.pdf',
                type: 'pdf',
              },
              { fileId: 10894616, fileName: '乡土中国.epub', type: 'file' },
              { fileName: '没有 id 的文件', type: 'file' },
            ],
          },
        ],
      },
    },
    {
      lessonId: 188703,
      lessonName: '第二课',
      // teachingSteps is a list here, not an object — both shapes occur.
      teachingSteps: [
        {
          elementContent: [
            // Same fileId as above: the teacher reused the handout.
            { fileModelList: [{ fileId: 10894438, fileName: '扫描操作.pdf' }] },
            {
              elementContent: undefined,
              fileModelList: [{ fileId: 10914251, fileName: '第二份.pdf', type: 'PDF' }],
            },
          ],
        },
      ],
    },
    { lessonId: 3, lessonName: '空课', teachingSteps: null },
  ];

  const files = flattenCoursewareFiles(lessons, {
    id: 37551,
    name: '《乡土中国》整本书阅读',
  });

  assert.equal(files.length, 3, 'dedupes by fileId and skips id-less rows');
  assert.deepEqual(
    files.map((file) => file.fileId),
    ['10894438', '10894616', '10914251'],
  );

  const first = files[0];
  assert.equal(first.name, '扫描操作.pdf');
  assert.equal(first.type, 'pdf');
  assert.equal(first.unitId, '37551');
  assert.equal(first.unitName, '《乡土中国》整本书阅读');
  assert.equal(first.lessonName, '0907本学期课程介绍');
  assert.equal(first.elementTitle, '语文作业：纸质作业转换指南');
});

test('flattenCoursewareFiles attaches the unit and lowercases the type', () => {
  const lessons = [
    {
      lessonId: 7,
      lessonName: 'Warm up',
      teachingSteps: [
        {
          elementContent: [
            {
              title: 'Syllabus',
              fileModelList: [
                { fileId: 1, fileName: 'AI-Foundations.docx', type: 'PDF' },
              ],
            },
          ],
        },
      ],
    },
  ];
  const files = flattenCoursewareFiles(lessons, {
    id: 37341,
    name: '大学AI建模与算法',
  });
  assert.equal(files.length, 1);
  assert.equal(files[0].unitId, '37341');
  assert.equal(files[0].unitName, '大学AI建模与算法');
  assert.equal(files[0].lessonName, 'Warm up');
  assert.equal(files[0].elementTitle, 'Syllabus');
  assert.equal(files[0].type, 'pdf');
});

test('flattenCoursewareFiles tolerates junk instead of throwing', () => {
  assert.deepEqual(flattenCoursewareFiles(null), []);
  assert.deepEqual(flattenCoursewareFiles([null, undefined, {}]), []);
  assert.deepEqual(
    flattenCoursewareFiles([{ teachingSteps: { elementContent: null } }]),
    [],
  );
  // A duplicate fileId inside a single element is still only listed once.
  const files = flattenCoursewareFiles([
    {
      teachingSteps: {
        elementContent: [
          {
            fileModelList: [
              { fileId: 9, fileName: 'a.pdf' },
              { fileId: 9, fileName: 'a.pdf' },
            ],
          },
        ],
      },
    },
  ]);
  assert.equal(files.length, 1);
});
