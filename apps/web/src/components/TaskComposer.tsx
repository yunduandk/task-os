import React, { useEffect, useState } from 'react';

interface TaskComposerProps {
  isOpen: boolean;
  onClose: () => void;
  onSubmit: (taskData: any) => void;
  lists: any[];
  members?: any[];
  agents?: any[];
  defaultListId?: string | null;
}

export function TaskComposer(props: TaskComposerProps) {
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [dueDate, setDueDate] = useState<Date | null>(null);
  const [dueTime, setDueTime] = useState<string>('');
  const [priority, setPriority] = useState<number>(0);
  const [assignee, setAssignee] = useState<string | null>('me');
  const [notifyUser, setNotifyUser] = useState<string | null>('me');
  const [repeat, setRepeat] = useState<string | null>(null);
  const [remind, setRemind] = useState<string | null>(null);
  const [selectedListId, setSelectedListId] = useState<string | null>(props.defaultListId || null);
  const [expandedSection, setExpandedSection] = useState<string | null>(null);
  const [currentMonth, setCurrentMonth] = useState(new Date());

  useEffect(() => {
    if (props.isOpen) {
      setTitle('');
      setDescription('');
      setDueDate(null);
      setDueTime('');
      setPriority(0);
      setAssignee('me');
      setNotifyUser('me');
      setRepeat(null);
      setRemind(null);
      setSelectedListId(props.defaultListId || null);
      setExpandedSection(null);
      setCurrentMonth(new Date());
    }
  }, [props.isOpen, props.defaultListId]);

  if (!props.isOpen) return null;

  const generateCalendarDays = () => {
    const year = currentMonth.getFullYear();
    const month = currentMonth.getMonth();
    const firstDay = new Date(year, month, 1);
    const lastDay = new Date(year, month + 1, 0);
    const daysInMonth = lastDay.getDate();
    const startDayOfWeek = firstDay.getDay();

    const days: Array<{ date: number; isCurrentMonth: boolean; fullDate: Date }> = [];

    // 上个月的日期
    const prevMonthLastDay = new Date(year, month, 0).getDate();
    for (let i = startDayOfWeek - 1; i >= 0; i--) {
      days.push({
        date: prevMonthLastDay - i,
        isCurrentMonth: false,
        fullDate: new Date(year, month - 1, prevMonthLastDay - i)
      });
    }

    // 当前月的日期
    for (let i = 1; i <= daysInMonth; i++) {
      days.push({
        date: i,
        isCurrentMonth: true,
        fullDate: new Date(year, month, i)
      });
    }

    // 下个月的日期
    const remainingDays = 42 - days.length;
    for (let i = 1; i <= remainingDays; i++) {
      days.push({
        date: i,
        isCurrentMonth: false,
        fullDate: new Date(year, month + 1, i)
      });
    }

    return days;
  };

  const isSameDay = (d1: Date, d2: Date) => {
    return d1.getFullYear() === d2.getFullYear() &&
           d1.getMonth() === d2.getMonth() &&
           d1.getDate() === d2.getDate();
  };

  const isToday = (date: Date) => isSameDay(date, new Date());

  const handleSubmit = () => {
    if (!title.trim()) return;

    let dueAt: string | null = null;
    if (dueDate) {
      const date = new Date(dueDate);
      if (dueTime) {
        const [hours, minutes] = dueTime.split(':').map(Number);
        date.setHours(hours, minutes, 0, 0);
      } else {
        date.setHours(23, 59, 0, 0);
      }
      dueAt = date.toISOString();
    }

    const isAgentAssignee = assignee?.startsWith('agent:');
    const agentId = isAgentAssignee && assignee ? assignee.slice(6) : null;

    props.onSubmit({
      title: title.trim(),
      description: description.trim() || undefined,
      listId: selectedListId,
      dueAt,
      priority,
      assigneeUserId: isAgentAssignee ? agentId : assignee,
      notifyUserId: notifyUser,
      agentAssignment: isAgentAssignee ? {
        agentId,
        assignmentType: 'solo' as const
      } : undefined,
      rrule: repeat || undefined,
      sourceType: 'human',
      sourceRef: 'ui.task_composer'
    });
    props.onClose();
  };

  const weekDays = ['日', '一', '二', '三', '四', '五', '六'];
  const repeatOptions = [
    { value: null, label: '不重复' },
    { value: 'FREQ=DAILY', label: '每天' },
    { value: 'FREQ=WEEKLY', label: '每周' },
    { value: 'FREQ=MONTHLY', label: '每月' },
    { value: 'FREQ=YEARLY', label: '每年' }
  ];
  const remindOptions = [
    { value: null, label: '不提醒' },
    { value: '0', label: '准时' },
    { value: '-5', label: '提前 5 分钟' },
    { value: '-15', label: '提前 15 分钟' },
    { value: '-30', label: '提前 30 分钟' },
    { value: '-60', label: '提前 1 小时' },
    { value: '-1440', label: '提前 1 天' }
  ];

  const formatDateDisplay = () => {
    if (!dueDate) return '设置截止日期';
    const today = new Date();
    const tomorrow = new Date(today);
    tomorrow.setDate(tomorrow.getDate() + 1);

    if (isSameDay(dueDate, today)) return '今天';
    if (isSameDay(dueDate, tomorrow)) return '明天';
    return `${dueDate.getMonth() + 1}月${dueDate.getDate()}日`;
  };

  return (
    <div className="task-composer-modal" onMouseDown={(e) => {
      if (e.target === e.currentTarget) props.onClose();
    }}>
      <div className="task-composer">
        {/* 标题输入 */}
        <div className="task-composer-header">
          <input
            type="text"
            placeholder="准备做什么？"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            autoFocus
          />
          {description !== '' && (
            <textarea
              placeholder="添加描述..."
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              style={{
                width: '100%',
                marginTop: '12px',
                minHeight: '60px',
                fontSize: '14px',
                background: 'transparent',
                border: 'none',
                borderBottom: '1px solid var(--washi-dark)',
                resize: 'vertical',
                fontFamily: 'inherit'
              }}
            />
          )}
        </div>

        {/* 配置区域 */}
        <div className="task-composer-sections">
          {/* 截止日期 */}
          <div className="task-composer-section" onClick={() => setExpandedSection(expandedSection === 'date' ? null : 'date')}>
            <span className="icon">📅</span>
            <span className="label">截止日期</span>
            <span className="value">
              {formatDateDisplay()}
              {dueTime && ` ${dueTime}`}
            </span>
            <span className="arrow">{expandedSection === 'date' ? '▲' : '▼'}</span>
          </div>
          {expandedSection === 'date' && (
            <div className="task-composer-expand">
              <div className="composer-quick-actions">
                <button onClick={() => { setDueDate(new Date()); }}>今天</button>
                <button onClick={() => { const d = new Date(); d.setDate(d.getDate() + 1); setDueDate(d); }}>明天</button>
                <button onClick={() => { const d = new Date(); d.setDate(d.getDate() + 7); setDueDate(d); }}>下周</button>
                <button onClick={() => setDueDate(null)}>清除</button>
              </div>
              <div className="composer-calendar-header">
                <button onClick={() => setCurrentMonth(new Date(currentMonth.getFullYear(), currentMonth.getMonth() - 1))}>←</button>
                <span className="month-year">{currentMonth.getFullYear()}年{currentMonth.getMonth() + 1}月</span>
                <button onClick={() => setCurrentMonth(new Date(currentMonth.getFullYear(), currentMonth.getMonth() + 1))}>→</button>
              </div>
              <div className="composer-calendar">
                {weekDays.map(d => <div key={d} className="dow">{d}</div>)}
                {generateCalendarDays().map((day, idx) => (
                  <div
                    key={idx}
                    className={`day ${day.isCurrentMonth ? '' : 'other-month'} ${isToday(day.fullDate) ? 'today' : ''} ${dueDate && isSameDay(dueDate, day.fullDate) ? 'selected' : ''}`}
                    onClick={() => setDueDate(day.fullDate)}
                  >
                    {day.date}
                  </div>
                ))}
              </div>
              <div className="composer-time-input" style={{ marginTop: '16px' }}>
                <span className="muted">时间</span>
                <input
                  type="time"
                  value={dueTime}
                  onChange={(e) => setDueTime(e.target.value)}
                />
                {dueTime && <button className="ghost" onClick={() => setDueTime('')}>清除</button>}
              </div>
            </div>
          )}

          {/* 优先级 */}
          <div className="task-composer-section" onClick={() => setExpandedSection(expandedSection === 'priority' ? null : 'priority')}>
            <span className="icon">🚩</span>
            <span className="label">优先级</span>
            <span className="value">
              {priority === 0 && 'P4'}
              {priority === 1 && 'P3'}
              {priority === 2 && 'P2'}
              {priority === 3 && 'P1'}
            </span>
            <span className="arrow">{expandedSection === 'priority' ? '▲' : '▼'}</span>
          </div>
          {expandedSection === 'priority' && (
            <div className="task-composer-expand">
              <div className="composer-priority-options">
                <div className={`composer-priority-option ${priority === 3 ? 'selected' : ''}`} onClick={() => setPriority(3)}>
                  <div className="flag priority-p1">P1</div>
                  <div className="name">最高优先级</div>
                </div>
                <div className={`composer-priority-option ${priority === 2 ? 'selected' : ''}`} onClick={() => setPriority(2)}>
                  <div className="flag priority-p2">P2</div>
                  <div className="name">高优先级</div>
                </div>
                <div className={`composer-priority-option ${priority === 1 ? 'selected' : ''}`} onClick={() => setPriority(1)}>
                  <div className="flag priority-p3">P3</div>
                  <div className="name">中优先级</div>
                </div>
                <div className={`composer-priority-option ${priority === 0 ? 'selected' : ''}`} onClick={() => setPriority(0)}>
                  <div className="flag priority-p4">P4</div>
                  <div className="name">低优先级</div>
                </div>
              </div>
            </div>
          )}

          {/* 指派人 */}
          <div className="task-composer-section" onClick={() => setExpandedSection(expandedSection === 'assignee' ? null : 'assignee')}>
            <span className="icon">👤</span>
            <span className="label">指派人</span>
            <span className="value">
              {assignee === 'me' ? '我自己' : assignee?.startsWith('agent:') ? `AI: ${props.agents?.find(a => a.id === assignee.slice(6))?.name || 'AI Agent'}` : assignee ? (props.members?.find(m => m.user?.id === assignee)?.user?.displayName || props.members?.find(m => m.user?.id === assignee)?.user?.email || '已指派') : '未指派'}
            </span>
            <span className="arrow">{expandedSection === 'assignee' ? '▲' : '▼'}</span>
          </div>
          {expandedSection === 'assignee' && (
            <div className="task-composer-expand">
              <div className="composer-assignee-list">
                <div className={`composer-assignee-option ${assignee === null ? 'selected' : ''}`} onClick={() => setAssignee(null)}>
                  <div className="avatar" style={{ background: 'var(--ink-ghost)' }}>?</div>
                  <div className="name">未指派</div>
                  {assignee === null && <span className="check">✓</span>}
                </div>
                <div className={`composer-assignee-option ${assignee === 'me' ? 'selected' : ''}`} onClick={() => setAssignee('me')}>
                  <div className="avatar">我</div>
                  <div className="name">我自己</div>
                  {assignee === 'me' && <span className="check">✓</span>}
                </div>
                {/* Workspace Members */}
                {props.members?.filter(m => m.user?.id).map(m => (
                  <div
                    key={m.user.id}
                    className={`composer-assignee-option ${assignee === m.user.id ? 'selected' : ''}`}
                    onClick={() => setAssignee(m.user.id)}
                  >
                    <div className="avatar" style={{ background: 'var(--kochiku)' }}>
                      {(m.user.displayName || m.user.email || '?')[0]}
                    </div>
                    <div className="name">{m.user.displayName || m.user.email}</div>
                    {assignee === m.user.id && <span className="check">✓</span>}
                  </div>
                ))}
                {/* AI Agents */}
                {props.agents?.filter(a => a.status === 'active').map(agent => (
                  <div
                    key={agent.id}
                    className={`composer-assignee-option ${assignee === `agent:${agent.id}` ? 'selected' : ''}`}
                    onClick={() => setAssignee(`agent:${agent.id}`)}
                  >
                    <div className="avatar" style={{ background: '#667eea' }}>AI</div>
                    <div className="name">{agent.name}</div>
                    {assignee === `agent:${agent.id}` && <span className="check">✓</span>}
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* 通知人 */}
          <div className="task-composer-section" onClick={() => setExpandedSection(expandedSection === 'notify' ? null : 'notify')}>
            <span className="icon">📣</span>
            <span className="label">通知人</span>
            <span className="value">
              {notifyUser === 'me'
                ? '我自己'
                : notifyUser
                  ? (props.members?.find((m) => m.user?.id === notifyUser)?.user?.displayName ||
                     props.members?.find((m) => m.user?.id === notifyUser)?.user?.email ||
                     '已设置')
                  : '未设置'}
            </span>
            <span className="arrow">{expandedSection === 'notify' ? '▲' : '▼'}</span>
          </div>
          {expandedSection === 'notify' && (
            <div className="task-composer-expand">
              <div className="composer-assignee-list">
                <div className={`composer-assignee-option ${notifyUser === 'me' ? 'selected' : ''}`} onClick={() => setNotifyUser('me')}>
                  <div className="avatar">我</div>
                  <div className="name">我自己（默认）</div>
                  {notifyUser === 'me' && <span className="check">✓</span>}
                </div>
                {props.members?.filter((m) => m.user?.id).map((m) => (
                  <div
                    key={`notify-${m.user.id}`}
                    className={`composer-assignee-option ${notifyUser === m.user.id ? 'selected' : ''}`}
                    onClick={() => setNotifyUser(m.user.id)}
                  >
                    <div className="avatar" style={{ background: 'var(--accent)' }}>
                      {(m.user.displayName || m.user.email || '?')[0]}
                    </div>
                    <div className="name">{m.user.displayName || m.user.email}</div>
                    {notifyUser === m.user.id && <span className="check">✓</span>}
                  </div>
                ))}
                <div className={`composer-assignee-option ${notifyUser === null ? 'selected' : ''}`} onClick={() => setNotifyUser(null)}>
                  <div className="avatar" style={{ background: 'var(--ink-ghost)' }}>-</div>
                  <div className="name">不通知</div>
                  {notifyUser === null && <span className="check">✓</span>}
                </div>
              </div>
            </div>
          )}

          {/* 重复 */}
          <div className="task-composer-section" onClick={() => setExpandedSection(expandedSection === 'repeat' ? null : 'repeat')}>
            <span className="icon">🔄</span>
            <span className="label">重复</span>
            <span className="value">{repeatOptions.find(r => r.value === repeat)?.label}</span>
            <span className="arrow">{expandedSection === 'repeat' ? '▲' : '▼'}</span>
          </div>
          {expandedSection === 'repeat' && (
            <div className="task-composer-expand">
              <div className="composer-repeat-options">
                {repeatOptions.map(opt => (
                  <div
                    key={opt.label}
                    className={`composer-repeat-option ${repeat === opt.value ? 'selected' : ''}`}
                    onClick={() => setRepeat(opt.value)}
                  >
                    {opt.label}
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* 提醒 */}
          <div className="task-composer-section" onClick={() => setExpandedSection(expandedSection === 'remind' ? null : 'remind')}>
            <span className="icon">⏰</span>
            <span className="label">提醒</span>
            <span className="value">{remindOptions.find(r => r.value === remind)?.label}</span>
            <span className="arrow">{expandedSection === 'remind' ? '▲' : '▼'}</span>
          </div>
          {expandedSection === 'remind' && (
            <div className="task-composer-expand">
              <div className="composer-remind-options">
                {remindOptions.map(opt => (
                  <div
                    key={opt.label}
                    className={`composer-remind-option ${remind === opt.value ? 'selected' : ''}`}
                    onClick={() => setRemind(opt.value)}
                  >
                    <span className="label">{opt.label}</span>
                    {remind === opt.value && <span className="check">✓</span>}
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* 所属区块 */}
          <div className="task-composer-section" onClick={() => setExpandedSection(expandedSection === 'list' ? null : 'list')}>
            <span className="icon">📋</span>
            <span className="label">区块</span>
            <span className="value">
              {props.lists.find(l => l.id === selectedListId)?.name || '未选择区块'}
            </span>
            <span className="arrow">{expandedSection === 'list' ? '▲' : '▼'}</span>
          </div>
          {expandedSection === 'list' && (
            <div className="task-composer-expand">
              <div className="composer-remind-options">
                {props.lists.map(list => (
                  <div
                    key={list.id}
                    className={`composer-remind-option ${selectedListId === list.id ? 'selected' : ''}`}
                    onClick={() => setSelectedListId(list.id)}
                  >
                    <span className="label">{list.name}</span>
                    {selectedListId === list.id && <span className="check">✓</span>}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* 底部操作 */}
        <div className="task-composer-footer">
          <button className="secondary" onClick={props.onClose}>取消</button>
          <button onClick={handleSubmit} disabled={!title.trim()}>创建任务</button>
        </div>
      </div>
    </div>
  );
}
