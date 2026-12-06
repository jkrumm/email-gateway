import { useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { Page, PageBar } from 'basalt-ui/page'
import { Alert } from 'basalt-ui/ui/alert'
import { Button } from 'basalt-ui/ui/button'
import { Card } from 'basalt-ui/ui/card'
import { Field, Form } from 'basalt-ui/ui/field'
import { PasswordInput } from 'basalt-ui/ui/password-input'
import { login } from '../lib/session'
import { sessionQuery } from '../queries/mail'

export function LoginView() {
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const queryClient = useQueryClient()

  async function handleSubmit(password: string) {
    setSubmitting(true)
    setError(null)
    try {
      await login(password)
      await queryClient.invalidateQueries({ queryKey: sessionQuery.queryKey })
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Login failed')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Page landmark>
      <PageBar title="Sign in" />
      <div className="grid place-items-center">
        <Card className="w-full max-w-sm">
          <div className="p-4">
            <Form onFormSubmit={(values) => void handleSubmit(String(values.password ?? ''))}>
              <Field label="Password" name="password">
                <PasswordInput
                  autoComplete="current-password"
                  // The login screen's only field: focusing it is the whole point of the page.
                  // oxlint-disable-next-line jsx-a11y/no-autofocus -- the only field of the page
                  autoFocus
                  required
                />
              </Field>
              {error ? <Alert tone="bad">{error}</Alert> : null}
              <Button type="submit" variant="primary" loading={submitting}>
                Sign in
              </Button>
            </Form>
          </div>
        </Card>
      </div>
    </Page>
  )
}
