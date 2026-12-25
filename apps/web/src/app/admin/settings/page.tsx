'use client';

import { useSyncExternalStore } from 'react';
import { Input, Select, Textarea } from '@/components/ui';
import { SettingsForm } from '@/components/admin/screen';

export default function SettingsPage() {
  const origin = useSyncExternalStore(
    () => () => {},
    () => window.location.origin,
    () => '',
  );
  return (
    <SettingsForm title="General Settings">
      {(settings, set) => (
        <>
          <tr>
            <th scope="row">Site Title</th>
            <td>
              <Input
                aria-label="Site Title"
                value={settings.siteTitle}
                onChange={(e) => set({ siteTitle: e.target.value })}
              />
            </td>
          </tr>
          <tr>
            <th scope="row">Tagline</th>
            <td>
              <Textarea
                aria-label="Tagline"
                rows={2}
                value={settings.siteDescription}
                onChange={(e) => set({ siteDescription: e.target.value })}
              />
              <p className="op-description">In a few words, explain what this site is about.</p>
            </td>
          </tr>
          <tr>
            <th scope="row">Site Address</th>
            <td>
              <Input aria-label="Site Address" value={origin} readOnly />
              <p className="op-description">OpenPress serves the site from this address.</p>
            </td>
          </tr>
          <tr>
            <th scope="row">Administration Email Address</th>
            <td>
              <Input
                aria-label="Administration Email Address"
                type="email"
                value={String(settings.adminEmail ?? '')}
                onChange={(e) => set({ adminEmail: e.target.value })}
              />
            </td>
          </tr>
          <tr>
            <th scope="row">Timezone</th>
            <td>
              <Select
                aria-label="Timezone"
                value={String(settings.timezone ?? 'UTC')}
                onChange={(e) => set({ timezone: e.target.value })}
              >
                {['UTC', 'Asia/Dhaka', 'Asia/Kolkata', 'Europe/London', 'America/New_York', 'America/Los_Angeles'].map(
                  (zone) => (
                    <option key={zone} value={zone}>
                      {zone}
                    </option>
                  ),
                )}
              </Select>
            </td>
          </tr>
          <tr>
            <th scope="row">Date Format</th>
            <td>
              <Select
                aria-label="Date Format"
                value={String(settings.dateFormat ?? 'F j, Y')}
                onChange={(e) => set({ dateFormat: e.target.value })}
              >
                <option value="F j, Y">F j, Y — October 28, 2026</option>
                <option value="Y-m-d">Y-m-d — 2026-10-28</option>
                <option value="m/d/Y">m/d/Y — 10/28/2026</option>
                <option value="d/m/Y">d/m/Y — 28/10/2026</option>
              </Select>
            </td>
          </tr>
          <tr>
            <th scope="row">Time Format</th>
            <td>
              <Select
                aria-label="Time Format"
                value={String(settings.timeFormat ?? 'g:i a')}
                onChange={(e) => set({ timeFormat: e.target.value })}
              >
                <option value="g:i a">g:i a — 10:42 am</option>
                <option value="H:i">H:i — 10:42</option>
              </Select>
            </td>
          </tr>
          <tr>
            <th scope="row">Week Starts On</th>
            <td>
              <Select
                aria-label="Week Starts On"
                value={String(settings.weekStartsOn ?? '1')}
                onChange={(e) => set({ weekStartsOn: e.target.value })}
              >
                <option value="0">Sunday</option>
                <option value="1">Monday</option>
                <option value="6">Saturday</option>
              </Select>
            </td>
          </tr>
          <tr>
            <th scope="row">Site Language</th>
            <td>
              <Select
                aria-label="Site Language"
                value={String(settings.siteLanguage ?? 'en')}
                onChange={(e) => set({ siteLanguage: e.target.value })}
              >
                <option value="en">English</option>
                <option value="bn">বাংলা</option>
              </Select>
            </td>
          </tr>
          <tr>
            <th scope="row">Membership</th>
            <td>
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={Boolean(settings.allowRegistration)}
                  onChange={(e) => set({ allowRegistration: e.target.checked })}
                />
                Anyone can register
              </label>
            </td>
          </tr>
          <tr>
            <th scope="row">Require Two-Factor Authentication</th>
            <td>
              {['ADMIN', 'EDITOR', 'AUTHOR', 'CONTRIBUTOR', 'SUBSCRIBER'].map((role) => {
                const required = Array.isArray(settings.require2faRoles)
                  ? (settings.require2faRoles as string[])
                  : [];
                return (
                  <label key={role} className="mr-3 inline-flex items-center gap-1">
                    <input
                      type="checkbox"
                      checked={required.includes(role)}
                      onChange={(e) =>
                        set({
                          require2faRoles: e.target.checked
                            ? [...required, role]
                            : required.filter((item) => item !== role),
                        })
                      }
                    />
                    {role.charAt(0) + role.slice(1).toLowerCase()}
                  </label>
                );
              })}
              <p className="op-description">
                Users in these roles must set up an authenticator app or passkey. They get a
                grace period after first sign-in; the only administrator is warned but never
                locked out.
              </p>
            </td>
          </tr>
          <tr>
            <th scope="row">2FA Grace Period (days)</th>
            <td>
              <Input
                aria-label="2FA grace period in days"
                type="number"
                min={0}
                max={90}
                value={Number(settings.require2faGraceDays ?? 7)}
                onChange={(e) => set({ require2faGraceDays: Number(e.target.value) })}
              />
            </td>
          </tr>
          <tr>
            <th scope="row">New User Default Role</th>
            <td>
              <Select
                aria-label="New User Default Role"
                value={String(settings.defaultRole ?? 'AUTHOR')}
                onChange={(e) => set({ defaultRole: e.target.value })}
              >
                <option value="AUTHOR">Author</option>
                <option value="EDITOR">Editor</option>
                <option value="ADMIN">Administrator</option>
              </Select>
            </td>
          </tr>
        </>
      )}
    </SettingsForm>
  );
}
