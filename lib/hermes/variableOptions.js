/**
 * Turn the local model variables into a picker group, so chat and Ask Hermes can
 * select a variable directly. Each row switches via `/model <model> --provider
 * <variable id>`; the variable id is written into Hermes `providers:` by the
 * model console, which is what makes the slug resolvable at switch time.
 */
function toRows(variables) {
  if (Array.isArray(variables)) return variables;
  if (variables && typeof variables === 'object') {
    return Object.entries(variables).map(([id, v]) => ({ id, ...(v || {}) }));
  }
  return [];
}

export function variablesToGroup(variables, currentModel, currentProvider) {
  const rows = toRows(variables)
    .map((v) => {
      const id = v?.model || '';
      if (!id) return null;
      return {
        id,
        label: v.label || v.id,
        sublabel: v.model,
        provider: v.id,
        isCurrent:
          id === currentModel &&
          (!currentProvider || v.id === currentProvider),
      };
    })
    .filter(Boolean);

  if (!rows.length) return null;
  return {
    slug: 'variables',
    name: '模型变量',
    isCurrent: false,
    authenticated: true,
    models: rows,
  };
}
