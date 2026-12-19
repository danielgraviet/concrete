import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { LegalConsent, PRIVACY_POLICY_URL, TERMS_OF_SERVICE_URL } from './legal';

describe('sign-in legal notice', () => {
  it('links the terms and privacy policy in a new tab', () => {
    const html = renderToStaticMarkup(<LegalConsent className="cl-legal" />);

    expect(html).toContain('By continuing, you agree to our');
    expect(html).toContain('Terms of Service');
    expect(html).toContain('Privacy Policy');
    expect(html).toContain(`href="${TERMS_OF_SERVICE_URL}"`);
    expect(html).toContain(`href="${PRIVACY_POLICY_URL}"`);
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).not.toContain('—');
  });
});
