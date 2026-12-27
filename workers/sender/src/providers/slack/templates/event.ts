import type { EventsTemplateVariables, TemplateEventData } from 'hawk-worker-sender/types/template-variables';
import { IncomingWebhookSendArguments } from '@slack/webhook';
import { block, element, object, TEXT_FORMAT_MRKDWN, TEXT_FORMAT_PLAIN } from 'slack-block-kit';
import { GroupedEventDBScheme } from '@hawk.so/types';
import { getEventLocation, getEventUrl, toMaxLen } from './utils';

const { text } = object;
const { button } = element;
const { section, actions, divider, context } = block;

const MAX_TITLE_LENGTH = 2999;

/**
 * Renders backtrace overview
 *
 * @param event - event to render
 */
function renderBacktrace(event: GroupedEventDBScheme): string {
  let code = '';

  const firstNotEmptyFrame = event.payload.backtrace?.find(frame => !!frame.sourceCode);

  if (!firstNotEmptyFrame) {
    return code;
  }

  code = firstNotEmptyFrame.sourceCode.map(({ line, content }) => {
    let colDelimiter = ':  ';

    if (line === firstNotEmptyFrame.line) {
      colDelimiter = ' ->';
    }

    const MAX_SOURCE_CODE_LINE_LENGTH = 65;

    return `${line}${colDelimiter}  ${toMaxLen(content, MAX_SOURCE_CODE_LINE_LENGTH)}`;
  }).join('\n');

  return code;
}

/**
 * Returns JSON with data substitutions
 *
 * @param tplData - event template data
 */
export default function render(tplData: EventsTemplateVariables): IncomingWebhookSendArguments {
  const eventInfo = tplData.events[0] as TemplateEventData;
  const event = eventInfo.event;
  const eventURL = getEventUrl(tplData.host, tplData.project, event, eventInfo.repetitionId);
  const location = getEventLocation(event);
  const code = renderBacktrace(event);

  const blocks = [
    section(
      text(toMaxLen(event.payload.title, MAX_TITLE_LENGTH), TEXT_FORMAT_PLAIN)
    ),
    ...(location ? [ context([ text(location) ]) ] : []),
    ...(code ? [ context([ text(`\`\`\`${code}\`\`\``, TEXT_FORMAT_MRKDWN) ]) ] : []),
    context([
      text(`*${eventInfo.newCount} new*   ${event.totalCount} total`, TEXT_FORMAT_MRKDWN),
    ]),
    divider(),
    actions([
      button('action', 'View event', {
        style: 'danger',
        url: eventURL,
      }),
    ]),
  ];

  return {
    blocks,
  };
}
