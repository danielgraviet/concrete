export const TERMS_OF_SERVICE_URL = 'https://useconcrete.app/terms';
export const PRIVACY_POLICY_URL = 'https://useconcrete.app/privacy';

const externalLink = {
  target: '_blank',
  rel: 'noopener noreferrer',
} as const;

/** Agreement line shown next to sign-in. Links open in a new tab. */
export function LegalConsent({ className }: { className?: string }) {
  return (
    <p className={className}>
      By continuing, you agree to our{' '}
      <a href={TERMS_OF_SERVICE_URL} {...externalLink}>
        Terms of Service
      </a>{' '}
      and{' '}
      <a href={PRIVACY_POLICY_URL} {...externalLink}>
        Privacy Policy
      </a>
      .
    </p>
  );
}
