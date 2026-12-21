import { MarkdownRenderer } from '../MarkdownRenderer';

export function WidgetPlanMessage({ content }: { content: string }) {
  return (
    <div className="disco-message-row is-assistant">
      <div className="disco-message-surface">
        <div className="disco-message-markdown disco-widget-proposal">
          <MarkdownRenderer inline showControls={false} content={content} />
        </div>
      </div>
    </div>
  );
}
