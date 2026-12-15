'use client';

import { useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';

/**
 * AI 澄清提问内联卡片。
 *
 * 渲染在消息流里（Transcript 末尾），用户在对话中直接点选/输入答案，
 * 不用切到独立的提示栏。多选/单选/自由输入三种形态和原来的
 * PromptDialogs 完全一致，onClarify(answer[, qid]) 签名不变。
 */

function QuestionChoices({ choices, selected, multiSelect, onSelect }) {
  if (multiSelect) {
    return (
      <div className="mt-2 flex flex-col gap-1">
        {choices.map((choice) => (
          <label
            key={choice}
            className="flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-sm hover:bg-[var(--surface-container-high)]"
          >
            <input
              type="checkbox"
              checked={selected.includes(choice)}
              onChange={(event) =>
                onSelect?.((current) =>
                  event.target.checked
                    ? [...current, choice]
                    : current.filter((item) => item !== choice),
                )
              }
            />
            <span>{choice}</span>
          </label>
        ))}
      </div>
    );
  }
  return (
    <div className="mt-2 flex flex-wrap gap-2">
      {choices.map((choice) => (
        <Button
          key={choice}
          size="sm"
          variant="secondary"
          onClick={() => onSelect?.(choice)}
        >
          {choice}
        </Button>
      ))}
    </div>
  );
}

function QuestionTextAnswer({ disabled, onSubmit }) {
  const [text, setText] = useState('');
  return (
    <div className="mt-2 flex gap-2">
      <Input
        value={text}
        onChange={(event) => setText(event.target.value)}
        placeholder="Your answer"
        disabled={disabled}
      />
      <Button
        size="sm"
        disabled={disabled || !text.trim()}
        onClick={() => {
          onSubmit?.(text.trim());
          setText('');
        }}
      >
        Send
      </Button>
    </div>
  );
}

function AnsweredBadge({ answer }) {
  return (
    <Badge variant="status-done" className="shrink-0">
      {answer}
    </Badge>
  );
}

function SingleClarifyBody({ clarify, onClarify }) {
  const choices = Array.isArray(clarify.choices) ? clarify.choices : [];
  const multiSelect = Boolean(clarify.multi_select) && choices.length > 0;
  const [selected, setSelected] = useState([]);

  return (
    <>
      <div className="text-sm font-semibold">Clarification needed</div>
      {clarify.question ? (
        <p className="mt-1 text-sm text-[var(--text-secondary)]">
          {clarify.question}
        </p>
      ) : null}
      {choices.length > 0 ? (
        <>
          <QuestionChoices
            choices={choices}
            selected={selected}
            multiSelect={multiSelect}
            onSelect={(next) => {
              if (multiSelect) {
                setSelected(next);
              } else {
                onClarify?.(next);
              }
            }}
          />
          {multiSelect ? (
            <div className="mt-3">
              <Button
                size="sm"
                disabled={selected.length === 0}
                onClick={() => onClarify?.(JSON.stringify(selected))}
              >
                Confirm
              </Button>
            </div>
          ) : null}
        </>
      ) : (
        <QuestionTextAnswer onSubmit={(text) => onClarify?.(text)} />
      )}
    </>
  );
}

function BatchQuestion({ question, index, onAnswer }) {
  const choices = Array.isArray(question.choices) ? question.choices : [];
  const multiSelect = Boolean(question.multi_select) && choices.length > 0;
  const [selected, setSelected] = useState([]);

  return (
    <li className="rounded-xl border border-[var(--border)] bg-[var(--surface-container-low)] px-3 py-2.5">
      <div className="flex items-start justify-between gap-2">
        <p className="min-w-0 text-sm text-[var(--text-primary)]">
          <span className="mr-1.5 font-semibold text-[var(--text-muted)]">
            {index + 1}.
          </span>
          {question.question}
        </p>
        {question.answered ? <AnsweredBadge answer={question.answer} /> : null}
      </div>
      {choices.length > 0 ? (
        <>
          <QuestionChoices
            choices={choices}
            selected={selected}
            multiSelect={multiSelect}
            onSelect={(next) => {
              if (multiSelect) {
                setSelected(next);
              } else {
                onAnswer?.(next);
              }
            }}
          />
          {multiSelect ? (
            <div className="mt-2">
              <Button
                size="sm"
                disabled={selected.length === 0}
                onClick={() => onAnswer?.(JSON.stringify(selected))}
              >
                Confirm
              </Button>
            </div>
          ) : null}
        </>
      ) : (
        <QuestionTextAnswer onSubmit={(text) => onAnswer?.(text)} />
      )}
    </li>
  );
}

function BatchClarifyBody({ clarify, onClarify }) {
  const questions = Array.isArray(clarify.questions) ? clarify.questions : [];
  const answeredCount = questions.filter(
    (question) => question.answered,
  ).length;

  return (
    <>
      <div className="flex items-center justify-between gap-2">
        <div className="text-sm font-semibold">Clarification needed</div>
        <Badge variant="secondary">
          {answeredCount}/{questions.length} answered
        </Badge>
      </div>
      <ol className="mt-3 space-y-2">
        {questions.map((question, index) => (
          <BatchQuestion
            key={question.qid}
            question={question}
            index={index}
            onAnswer={(answer) => onClarify?.(answer, question.qid)}
          />
        ))}
      </ol>
    </>
  );
}

export default function ClarifyCard({ clarify, onClarify, inline = false }) {
  if (!clarify) return null;

  const body = clarify.batch ? (
    <BatchClarifyBody clarify={clarify} onClarify={onClarify} />
  ) : (
    <SingleClarifyBody clarify={clarify} onClarify={onClarify} />
  );

  if (inline) {
    return (
      <div className="flex w-full flex-col items-start">
        <div
          className="max-w-[min(1000px,94%)] rounded-xl border border-[var(--border)] bg-[var(--surface-card)] px-3.5 py-2.5 text-sm leading-relaxed text-[var(--text-primary)] shadow-sm"
          role="group"
          aria-label="Clarification needed"
        >
          {body}
        </div>
      </div>
    );
  }

  return (
    <div className="rounded-xl border border-[var(--border)] bg-[var(--surface-card)] px-3 py-3">
      {body}
    </div>
  );
}