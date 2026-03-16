import React from 'react';

export function Modal(props: {
  title: string;
  children: React.ReactNode;
  actions?: React.ReactNode;
  onClose: () => void;
}) {
  return (
    <div
      className="modalBackdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) props.onClose();
      }}
    >
      <div className="modal">
        <div className="modalHeader">
          <div className="h2">{props.title}</div>
          <button className="danger" onClick={props.onClose}>关闭</button>
        </div>
        <div className="modalBody">{props.children}</div>
        {props.actions ? <div className="modalFooter">{props.actions}</div> : null}
      </div>
    </div>
  );
}
