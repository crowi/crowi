'use client';

import { AtSign, KeyRound, Mail, User } from 'lucide-react';
import { useState } from 'react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { apiClient } from '@/lib/api-client';
import { loginWithPassword } from '@/lib/auth-login';
import { getLocale } from '@paraglide/runtime.js';
import { errorMessage } from '@/lib/error-message';
import * as m from '@paraglide/messages.js';

export function InstallerForm() {
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errors, setErrors] = useState<string[]>([]);
  const [formData, setFormData] = useState({
    username: '',
    name: '',
    email: '',
    password: '',
  });

  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const { name, value } = e.target;
    setFormData((prev) => ({ ...prev, [name]: value }));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsSubmitting(true);
    setErrors([]);

    try {
      // RFC-0006 Phase 4 Batch 1 — switched from `apiClient.installer.createAdmin`
      // to `apiClient.installer.createAdmin.$post`. The Hono handler keeps the
      // legacy semantics: HTTP 200 with `status: 'ok' | 'error'` for the
      // create-user happy/sad path, and HTTP 400 when the app is already
      // installed (also carrying `status: 'error'`).
      const response = await apiClient.installer.createAdmin.$post({
        json: {
          registerForm: { ...formData, lang: getLocale() },
        },
      });

      if (response.status === 200 || response.status === 400) {
        const body = await response.json();
        if (body.status === 'ok') {
          // Auto sign-in as the just-created admin and land on the admin
          // dashboard with the welcome modal trigger. Use a document
          // navigation at this one-time installation boundary: mutating the
          // installer-status cache while still on `/installer` would make
          // `InstallerGate` race its own `replace('/')` against this intended
          // destination. The fresh document also reloads the irreversible
          // installed status instead of carrying the pre-install cache.
          const loginResult = await loginWithPassword(formData.email, formData.password);
          window.location.replace(loginResult.kind === 'authenticated' ? '/admin?welcome=installed' : '/login');
          return;
        } else if (body.errors) {
          setErrors(body.errors);
        } else if (body.message) {
          setErrors([body.message]);
        } else {
          setErrors([errorMessage((body as { error?: { code?: string } }).error?.code, m['installer.unexpected_error']())]);
        }
      } else {
        setErrors([m['installer.unexpected_error']()]);
      }
    } catch {
      setErrors([m['installer.network_error']()]);
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <Card className="shadow-2xl">
      <CardHeader className="space-y-1">
        <CardTitle className="text-xl text-center">{m['installer.title']()}</CardTitle>
        <CardDescription className="text-center">{m['installer.description']()}</CardDescription>
      </CardHeader>
      <CardContent>
        {errors.length > 0 && (
          <Alert variant="destructive" className="mb-4">
            <AlertDescription>
              <ul className="list-disc list-inside space-y-1">
                {errors.map((error, index) => (
                  <li key={index}>{error}</li>
                ))}
              </ul>
            </AlertDescription>
          </Alert>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="username">{m['installer.username_label']()}</Label>
            <div className="relative">
              <AtSign className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
              <Input
                id="username"
                name="username"
                type="text"
                placeholder={m['installer.username_placeholder']()}
                value={formData.username}
                onChange={handleChange}
                className="pl-10"
                required
              />
            </div>
            <p className="text-xs text-muted-foreground">{m['installer.username_hint']()}</p>
          </div>

          <div className="space-y-2">
            <Label htmlFor="name">{m['installer.name_label']()}</Label>
            <div className="relative">
              <User className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
              <Input
                id="name"
                name="name"
                type="text"
                placeholder={m['installer.name_placeholder']()}
                value={formData.name}
                onChange={handleChange}
                className="pl-10"
                required
              />
            </div>
          </div>

          <div className="space-y-2">
            <Label htmlFor="email">{m['installer.email_label']()}</Label>
            <div className="relative">
              <Mail className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
              <Input id="email" name="email" type="email" placeholder="E-mail" value={formData.email} onChange={handleChange} className="pl-10" required />
            </div>
          </div>

          <div className="space-y-2">
            <Label htmlFor="password">{m['installer.password_label']()}</Label>
            <div className="relative">
              <KeyRound className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
              <Input
                id="password"
                name="password"
                type="password"
                placeholder="Password"
                value={formData.password}
                onChange={handleChange}
                className="pl-10"
                required
                minLength={6}
              />
            </div>
            <p className="text-xs text-muted-foreground">{m['installer.password_hint']()}</p>
          </div>

          <Button type="submit" className="w-full" size="lg" disabled={isSubmitting}>
            {isSubmitting ? m['installer.submitting']() : m['installer.submit']()}
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}
