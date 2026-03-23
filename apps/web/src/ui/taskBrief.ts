export function taskDisplayTitle(task: any) {
  const briefCamel = typeof task?.briefTitle === 'string' ? task.briefTitle.trim() : '';
  if (briefCamel) return briefCamel;
  const briefSnake = typeof task?.brief_title === 'string' ? task.brief_title.trim() : '';
  if (briefSnake) return briefSnake;
  const title = typeof task?.title === 'string' ? task.title.trim() : '';
  if (title) return title;
  return '未命名任务';
}

export function timeBlockDisplayTitle(block: any) {
  if (block?.task) {
    return taskDisplayTitle(block.task);
  }
  const title = typeof block?.title === 'string' ? block.title.trim() : '';
  if (/^focus$/i.test(title)) return '专注时间';
  if (title) return title;
  return '（时间块）';
}

export function isStandaloneFocusBlock(block: any) {
  const title = typeof block?.title === 'string' ? block.title.trim() : '';
  return /^focus$/i.test(title) && !block?.taskId && !block?.task_id;
}
