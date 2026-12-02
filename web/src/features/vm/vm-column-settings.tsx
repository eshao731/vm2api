import { Columns3, RotateCcw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import type { VmListColumn } from './vm-list-columns'

export function VmColumnSettings({
  columns,
  hidden,
  label,
  onChange,
}: {
  columns: readonly VmListColumn[]
  hidden: readonly VmListColumn[]
  label: (column: VmListColumn) => string
  onChange: (hidden: VmListColumn[]) => void
}) {
  const count = columns.filter((id) => !hidden.includes(id)).length
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button
          type='button'
          variant='outline'
          size='sm'
          className='h-7 gap-1 px-2 text-xs'
          aria-label='列设置'
        >
          <Columns3 className='size-3.5' />
          列设置{' '}
          <span className='text-muted-foreground tabular-nums'>
            {count}/{columns.length}
          </span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align='end'
        collisionPadding={8}
        className='w-72 max-w-[calc(100vw-1rem)]'
      >
        <DropdownMenuLabel className='text-xs'>显示列</DropdownMenuLabel>
        <DropdownMenuSeparator />
        <div className='grid grid-cols-2 gap-0.5'>
          {columns.map((id) => (
            <DropdownMenuCheckboxItem
              key={id}
              checked={!hidden.includes(id)}
              onSelect={(event) => event.preventDefault()}
              onCheckedChange={(checked) =>
                onChange(
                  checked ? hidden.filter((key) => key !== id) : [...hidden, id]
                )
              }
              className='min-h-8 text-xs'
            >
              {label(id)}
            </DropdownMenuCheckboxItem>
          ))}
        </div>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          onSelect={() => onChange([])}
          className='justify-center text-xs'
        >
          <RotateCcw className='size-3.5' />
          恢复默认
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
