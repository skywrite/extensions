import { Button, FileButton } from '@mantine/core'
import type { Run, SettingsKit } from '@skywrite/core/extensions'
import { useEffect, useRef, useState } from 'react'
import type { StrongConnectionView } from '../lib/connection.ts'
import type { StrongExportSummary, WeightUnit } from '../lib/workoutExport.ts'
import { StrongAccount } from './StrongAccount.tsx'

export function StrongSettings({ run, ui }: { run: Run; ui: SettingsKit }) {
  const { Block, Row } = ui
  const [view, setView] = useState<StrongConnectionView | null>(null)
  const [statusProblem, setStatusProblem] = useState('')
  const [statusAttempt, setStatusAttempt] = useState(0)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const [needsUnit, setNeedsUnit] = useState<File | null>(null)
  const resetFile = useRef<(() => void) | null>(null)
  const statusVersion = useRef(0)

  useEffect(() => {
    const refresh = async () => {
      const version = ++statusVersion.current
      try {
        const result = await run('strong:status')
        if (version !== statusVersion.current) return
        if (result.data && result.status === 'success') {
          setView(result.data as StrongConnectionView)
          setStatusProblem('')
        } else setStatusProblem(result.message ?? 'Sky could not check the Strong connection.')
      } catch {
        if (version === statusVersion.current) setStatusProblem('Sky could not check the Strong connection.')
      }
    }
    void refresh()
    // The active sign-in can be replaced from another Sky tab.
    window.addEventListener('focus', refresh)
    return () => {
      statusVersion.current++
      window.removeEventListener('focus', refresh)
    }
  }, [run, statusAttempt])

  const importFile = async (file: File, weightUnit?: WeightUnit) => {
    setBusy(true)
    setProblem(null)
    setNeedsUnit(null)
    try {
      const answer = await run('strong:import', { csv: await file.text(), ...(weightUnit ? { weightUnit } : {}) })
      if (answer.data?.needsWeightUnit) {
        setNeedsUnit(file)
        return
      }
      if (answer.status !== 'success' || !answer.data) {
        setProblem(answer.message ?? 'Sky could not import the workout CSV. Choose a new export and try again.')
        return
      }
      setView((previous) => ({
        ...previous,
        state: previous?.state ?? 'disconnected',
        export: answer.data as StrongExportSummary,
      }))
    } catch {
      setProblem('Sky could not read the selected CSV. Choose the export again.')
    } finally {
      resetFile.current?.()
      setBusy(false)
    }
  }

  const latest = view?.export
  const detail = latest
    ? `${latest.workouts} ${latest.workouts === 1 ? 'workout' : 'workouts'} · ${latest.sets} ${latest.sets === 1 ? 'set' : 'sets'} · Imported ${latest.importedOn}`
    : 'Import a previously exported workout history.'

  return (
    <>
      {statusProblem ? (
        <Block head="Strong account">
          <p className="sky-set-warn" role="alert">
            {statusProblem}
          </p>
          <Button
            size="sm"
            onClick={() => {
              setStatusProblem('')
              setStatusAttempt((attempt) => attempt + 1)
            }}
          >
            Retry connection status
          </Button>
        </Block>
      ) : (
        <StrongAccount
          view={view}
          run={run}
          ui={ui}
          onChange={(next) => {
            statusVersion.current++
            setView(next)
          }}
        />
      )}
      <Block head="Workout export">
        <Row label={<span role="status">{latest ? 'Strong CSV imported' : 'Workout export'}</span>} sub={detail} last>
          <FileButton
            accept=".csv,text/csv"
            resetRef={resetFile}
            disabled={busy}
            onChange={(file) => {
              if (file) void importFile(file)
            }}
          >
            {(props) => (
              <Button {...props} size="sm" variant="primary" loading={busy}>
                Import Strong CSV
              </Button>
            )}
          </FileButton>
        </Row>
        {needsUnit && (
          <Row label="Weight unit" sub="Choose the unit used for weights in this export." last>
            <Button size="sm" onClick={() => void importFile(needsUnit, 'lb')}>
              Pounds (lb)
            </Button>
            <Button size="sm" onClick={() => void importFile(needsUnit, 'kg')}>
              Kilograms (kg)
            </Button>
          </Row>
        )}
        {problem && (
          <p className="sky-set-warn" role="alert">
            {problem}
          </p>
        )}
      </Block>
    </>
  )
}
