import Markdown from '@/components/ui/Markdown';

const content = `
# 交互测试

\`\`\`diagram
{
  "title": "三次考试平均分",
  "chart": {
    "type": "bar",
    "labels": ["数学", "物理", "化学", "生物"],
    "series": [
      { "name": "第一次", "values": [72, 68, 75, 70] },
      { "name": "第二次", "values": [80, 74, 78, 82] }
    ],
    "yLabel": "平均分"
  }
}
\`\`\`

\`\`\`diagram
{
  "title": "解一元二次方程",
  "view": { "x": [0, 10], "y": [0, 8] },
  "flow": {
    "nodes": [
      { "id": "a", "text": "写出方程", "x": 5, "y": 7, "w": 4, "h": 1.1, "shape": "round" },
      { "id": "b", "text": "计算 Δ", "x": 5, "y": 4.8, "w": 4, "h": 1.1 },
      { "id": "c", "text": "Δ≥0 ?", "x": 5, "y": 2.5, "w": 2.4, "h": 1.4, "shape": "diamond" },
      { "id": "d", "text": "两个根", "x": 2, "y": 0.7, "w": 2.4, "h": 0.9, "shape": "round" },
      { "id": "e", "text": "无实根", "x": 8, "y": 0.7, "w": 2.4, "h": 0.9, "shape": "round" }
    ],
    "edges": [
      { "from": "a", "to": "b" },
      { "from": "b", "to": "c" },
      { "from": "c", "to": "d", "label": "是" },
      { "from": "c", "to": "e", "label": "否" }
    ],
    "steps": [
      { "title": "先写方程", "text": "把方程整理成 ax²+bx+c=0。", "nodes": ["a"] },
      { "title": "再算判别式", "text": "Δ=b²−4ac。", "nodes": ["b"], "edges": [0, 1] },
      { "title": "根据符号分支", "text": "Δ≥0 有两个实根；Δ<0 没有实根。", "nodes": ["c", "d", "e"], "edges": [2, 3] }
    ]
  }
}
\`\`\`

\`\`\`diagram
{
  "title": "占比",
  "chart": {
    "type": "pie",
    "labels": ["数学", "物理", "化学", "生物"],
    "series": [{ "name": "得分", "values": [88, 76, 92, 81] }]
  }
}
\`\`\`
`;

export default function DiagramPreviewPage() {
  return (
    <main style={{ maxWidth: 900, margin: '0 auto', padding: '24px 16px 80px' }}>
      <Markdown>{content}</Markdown>
    </main>
  );
}