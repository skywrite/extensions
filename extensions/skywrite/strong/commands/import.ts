import * as path from 'node:path'
import { Arg, Command, CommandResult, Flag } from '@skywrite/commands'
import type { CommandArgs, CommandDescription, InferParams } from '@skywrite/commands'
import { readTextFile } from '@skywrite/core/fs'
import {
  importStrongExport,
  StrongExportError,
  StrongExportWeightUnitRequired,
  type StrongExportSummary,
} from '../lib/workoutExport.ts'

const params = {
  file: Arg.string('Workout CSV exported from Strong', { optional: true }),
  csv: Flag.string('Workout export uploaded from Strong settings', { optional: true, hidden: true }),
  weightUnit: Flag.string('Weight unit for an export without units (lb or kg)', { optional: true }),
}

type Result = StrongExportSummary | { needsWeightUnit: true }

export default class StrongImportTask extends Command {
  static override description: CommandDescription = {
    name: 'strong:import',
    description: 'Import a Strong workout CSV for daily recaps',
    usage: ['sky strong:import /path/to/strong.csv', 'sky strong:import /path/to/strong.csv --weight-unit lb'],
    params,
  }

  async run({ args, context }: CommandArgs<InferParams<typeof params>>): Promise<CommandResult<Result>> {
    const { csv, file, weightUnit } = args
    if (!csv && !file) return CommandResult.fail('Choose the workout CSV exported from Strong’s Settings.')
    if (weightUnit && weightUnit !== 'lb' && weightUnit !== 'kg') {
      return CommandResult.fail('Choose lb or kg for the weight unit.')
    }
    try {
      const text = csv ?? (await readTextFile(path.resolve(context.env.SKY_USER_CWD ?? process.cwd(), file!)))
      const summary = await importStrongExport(
        context,
        text,
        weightUnit === 'lb' || weightUnit === 'kg' ? weightUnit : undefined,
      )
      context.output.log(`Imported ${summary.workouts} workouts (${summary.sets} sets).`)
      return CommandResult.success(summary)
    } catch (error) {
      if (error instanceof StrongExportWeightUnitRequired) {
        return CommandResult.fail(error.message, { needsWeightUnit: true })
      }
      if (error instanceof StrongExportError) return CommandResult.fail(error.message)
      return CommandResult.error(error as Error, `Could not import the Strong CSV. ${(error as Error).message}`)
    }
  }
}
