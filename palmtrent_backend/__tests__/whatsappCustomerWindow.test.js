jest.mock('axios', () => ({ post: jest.fn() }));

jest.mock('../services/integrationSettingsService', () => ({
  getIntegrationConfig: jest.fn().mockResolvedValue({})
}));

jest.mock('../models/WhatsappSession', () => ({
  findOne: jest.fn(),
  updateOne: jest.fn(),
  deleteOne: jest.fn()
}));

const axios = require('axios');
const WhatsappSession = require('../models/WhatsappSession');
const whatsappService = require('../services/whatsappService');

const HOUR = 60 * 60 * 1000;

function jobBooking() {
  return {
    _id: 'booking-1',
    bookingReference: 'PT-2026-JOB',
    route: {
      pickup: { address: 'Harare\nDepot', date: '2026-12-30T08:00:00Z' },
      delivery: { address: 'Mutare' }
    },
    cargoDetails: { type: 'General', weight: 500 },
    pricing: { totals: { total: 600, transporterTotal: 412.5, platformTotal: 187.5 } }
  };
}

function lastPayload() {
  return axios.post.mock.calls[axios.post.mock.calls.length - 1][1];
}

describe('whatsappService 24-hour customer-service window', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    whatsappService.lastInboundAt.clear();
    delete process.env.WHATSAPP_TEMPLATE_NEW_JOB_ALERT;
    delete process.env.WHATSAPP_TEMPLATE_LANGUAGE;
    axios.post.mockResolvedValue({ data: { messages: [{ id: 'wamid-out' }] } });
    WhatsappSession.updateOne.mockReturnValue(Promise.resolve({}));
    WhatsappSession.findOne.mockResolvedValue(null);
  });

  test('outside the window (no inbound message on record) a job alert is sent as a template', async () => {
    const result = await whatsappService.sendNewJobAlert('+263771234567', jobBooking());

    expect(result.success).toBe(true);
    expect(WhatsappSession.findOne).toHaveBeenCalledWith({ phoneNumber: '263771234567' }, 'lastInboundAt');
    const payload = lastPayload();
    expect(payload.type).toBe('template');
    expect(payload.to).toBe('263771234567');
    expect(payload.template.name).toBe('palmtrent_new_job_alert');
    expect(payload.template.language).toEqual({ code: 'en' });

    const body = payload.template.components.find(component => component.type === 'body');
    expect(body.parameters.map(param => param.text)).toEqual([
      'Harare Depot',
      'Mutare',
      'General (500 kg)',
      '$412.50',
      expect.any(String)
    ]);
    const buttons = payload.template.components.filter(component => component.type === 'button');
    expect(buttons.map(button => button.parameters[0].payload)).toEqual([
      'accept_booking-1',
      'decline_booking-1',
      'details_booking-1'
    ]);
  });

  test('inside the window the job alert stays a free-form interactive message', async () => {
    await whatsappService.recordInboundMessage('263771234567', new Date());

    expect(WhatsappSession.updateOne).toHaveBeenCalledWith(
      { phoneNumber: '263771234567' },
      { $set: { lastInboundAt: expect.any(Date) } },
      { upsert: true }
    );

    await whatsappService.sendNewJobAlert('+263771234567', jobBooking());

    const payload = lastPayload();
    expect(payload.type).toBe('interactive');
    expect(payload.interactive.body.text).toContain('$412.50');
    expect(payload.interactive.body.text).not.toContain('$510.00');
    expect(WhatsappSession.findOne).not.toHaveBeenCalled();
  });

  test('a last inbound message older than 24h falls back to the configured template name', async () => {
    process.env.WHATSAPP_TEMPLATE_NEW_JOB_ALERT = 'custom_job_alert_v2';
    process.env.WHATSAPP_TEMPLATE_LANGUAGE = 'en_US';
    WhatsappSession.findOne.mockResolvedValue({ lastInboundAt: new Date(Date.now() - 25 * HOUR) });

    await whatsappService.sendNewJobAlert('0771234567', jobBooking());

    const payload = lastPayload();
    expect(payload.type).toBe('template');
    expect(payload.template.name).toBe('custom_job_alert_v2');
    expect(payload.template.language).toEqual({ code: 'en_US' });
  });

  test('a recent inbound message recorded by another instance keeps free-form sends', async () => {
    whatsappService.lastInboundAt.set('263771234567', Date.now() - 30 * HOUR);
    WhatsappSession.findOne.mockResolvedValue({ lastInboundAt: new Date(Date.now() - 2 * HOUR) });

    await whatsappService.sendPaymentReleased('+263771234567', jobBooking());

    const payload = lastPayload();
    expect(payload.type).toBe('text');
    expect(payload.text.body).toContain('$412.50');
  });

  test('other proactive notifications use their own templates outside the window', async () => {
    await whatsappService.sendPaymentReleased('+263771234567', jobBooking(), 99);
    expect(lastPayload().template.name).toBe('palmtrent_payment_released');
    expect(lastPayload().template.components[0].parameters.map(param => param.text))
      .toEqual(['PT-2026-JOB', '$99.00']);

    await whatsappService.sendSOSAlert('+263771234567', {
      emergencyType: 'hijacking',
      contactPhone: '+263770000000',
      bookingReference: 'PT-2026-JOB',
      location: { address: 'Beitbridge Road' }
    });
    expect(lastPayload().template.name).toBe('palmtrent_sos_alert');
    expect(lastPayload().template.components[0].parameters.map(param => param.text))
      .toEqual(['PT-2026-JOB', 'Beitbridge Road', 'hijacking', 'Palmtrent user', '+263770000000']);
  });

  test('clearing a conversation keeps the inbound timestamp', () => {
    whatsappService.clearSession('263771234567');

    expect(WhatsappSession.deleteOne).not.toHaveBeenCalled();
    expect(WhatsappSession.updateOne).toHaveBeenCalledWith(
      { phoneNumber: '263771234567' },
      { $set: expect.objectContaining({ state: 'IDLE', context: {} }) }
    );
  });

  test('quick-reply taps on template messages are parsed as button replies', () => {
    const parsed = whatsappService.parseWebhookMessage({
      entry: [{ changes: [{ value: { messages: [{
        id: 'wamid-in',
        from: '263771234567',
        timestamp: '1767000000',
        type: 'button',
        button: { payload: 'accept_booking-1', text: 'Accept Job' }
      }] } }] }]
    });

    expect(parsed.buttonReply).toEqual({ id: 'accept_booking-1', title: 'Accept Job' });
  });

  test('earnings fall back to total less the recorded platform fee when no payout is priced', () => {
    expect(whatsappService.getTransporterEarnings({ pricing: { totals: { total: 200, platformTotal: 30 } } })).toBe(170);
    expect(whatsappService.getTransporterEarnings({ totalAmount: 50 })).toBe(50);
  });
});
