// Collapsed output keeps its source item, not a hidden Markdown/diff DOM tree.
// Weak keys let removed rows and their output nodes be collected together.
export function createActivityOutputs(paint) {
  const records = new WeakMap();
  function release(record) {
    record.out.replaceChildren();
    delete record.out.dataset.outputKind;
    delete record.out.dataset.renderedReasoning;
    record.painted = null;
  }
  return {
    update(row, out, item, data) {
      const previous = records.get(row);
      records.set(row, {
        out,
        item,
        data,
        painted: previous?.out === out ? previous.painted : null,
      });
    },
    sync(row, visible) {
      const record = records.get(row);
      if (!record) return;
      if (!visible) {
        if (record.out.hasChildNodes()) release(record);
        return;
      }
      if (record.painted === record.item) return;
      paint(record.out, record.item, record.data);
      record.painted = record.item;
    },
    remove(row) {
      const record = records.get(row);
      if (record) release(record);
      records.delete(row);
    },
  };
}
