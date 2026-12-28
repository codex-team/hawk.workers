import { event, handler, last, text } from '../shared';
import { isEvidence } from './inspect-source';

export const diagnose = handler(async state => {
  const data = last(state, 'source')?.data;

  return isEvidence(data) && text(data.diagnosis) ? event('diagnosis', 'diagnosis', data) : event('missing');
});
