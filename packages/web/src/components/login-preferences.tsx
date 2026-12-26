import { LocaleSwitcher } from '@/components/locale-switcher';
import { ThemeToggle } from '@/components/theme-toggle';
import { isIosAppSignIn } from '@/lib/login-redirect';

/**
 * The theme and language switches in the corner of the sign-in screens.
 *
 * Left out of the sheet the iOS app signs in through: it uses a private
 * browser session, so a choice made there is forgotten when the sheet closes,
 * and the device's own appearance and language already apply.
 */
export function LoginPreferences({ continueTo }: { continueTo: string | string[] | undefined }) {
  if (isIosAppSignIn(continueTo)) return null;
  return (
    <div className="absolute right-4 top-4 flex items-center gap-2">
      <ThemeToggle />
      <LocaleSwitcher />
    </div>
  );
}
