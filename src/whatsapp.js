// WhatsApp: only approved Dutch templates in isolated test mode.
// Never enable a production sending path here.
import { getApplication, logMessage } from './db.js';
import { createTestDispatcher, normalizePhone } from './whatsapp-test-dispatcher.js';
const dispatcher = createTestDispatcher({ getApplication, logMessage });
export { normalizePhone };
export const configured = dispatcher.configured;
export const sendTemplate = dispatcher.sendTemplate;
