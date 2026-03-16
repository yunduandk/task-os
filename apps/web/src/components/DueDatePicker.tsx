import React, { useState } from 'react';

export function DueDatePicker(props: {
  currentDueAt: string | null;
  onConfirm: (dueAt: string | null) => void;
  onCancel: () => void;
  onClear: () => void;
}) {
  const [date, setDate] = useState(() => {
    if (props.currentDueAt) {
      return new Date(props.currentDueAt).toISOString().split('T')[0];
    }
    return new Date().toISOString().split('T')[0];
  });
  const [time, setTime] = useState(() => {
    if (props.currentDueAt) {
      const d = new Date(props.currentDueAt);
      return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    }
    return '18:00';
  });

  const handleConfirm = () => {
    if (date) {
      const [year, month, day] = date.split('-').map(Number);
      const [hours, minutes] = time.split(':').map(Number);
      const d = new Date(year, month - 1, day, hours, minutes, 0);
      props.onConfirm(d.toISOString());
    } else {
      props.onConfirm(null);
    }
  };

  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        background: 'rgba(0,0,0,0.2)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        zIndex: 1000
      }}
      onClick={props.onCancel}
    >
      <div
        style={{
          background: 'var(--washi)',
          padding: '24px',
          borderRadius: '8px',
          boxShadow: '0 8px 32px rgba(0,0,0,0.15)',
          minWidth: '280px'
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div style={{ marginBottom: '16px', fontSize: '16px', fontWeight: 500 }}>
          选择截止时间
        </div>

        <div style={{ display: 'flex', gap: '8px', marginBottom: '16px' }}>
          <input
            type="date"
            value={date}
            onChange={(e) => setDate(e.target.value)}
            style={{
              flex: 1,
              padding: '10px',
              fontSize: '14px',
              border: '1px solid var(--washi-dark)',
              borderRadius: '4px'
            }}
          />
          <input
            type="time"
            value={time}
            onChange={(e) => setTime(e.target.value)}
            style={{
              width: '100px',
              padding: '10px',
              fontSize: '14px',
              border: '1px solid var(--washi-dark)',
              borderRadius: '4px'
            }}
          />
        </div>

        <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end' }}>
          <button className="secondary" onClick={props.onCancel}>
            取消
          </button>
          <button className="danger" onClick={props.onClear}>
            清除
          </button>
          <button onClick={handleConfirm}>
            确认
          </button>
        </div>
      </div>
    </div>
  );
}
