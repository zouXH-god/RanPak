<template>
  <div ref="editorHost" class="code-text-editor"></div>
</template>

<script setup>
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { basicSetup } from 'codemirror'
import { EditorState, Compartment } from '@codemirror/state'
import { EditorView, keymap } from '@codemirror/view'
import { LanguageDescription } from '@codemirror/language'
import { languages } from '@codemirror/language-data'

const props = defineProps({
  modelValue: { type: String, default: '' },
  filename: { type: String, default: '' },
  readonly: { type: Boolean, default: false },
})
const emit = defineEmits(['update:modelValue', 'save'])

const editorHost = ref(null)
const languageSlot = new Compartment()
const editableSlot = new Compartment()
let editor = null
let languageRequest = 0

async function applyLanguage(filename) {
  const requestId = ++languageRequest
  const description = LanguageDescription.matchFilename(languages, String(filename || ''))
  let extension = []
  try {
    if (description) extension = await description.load()
  } catch {
    extension = []
  }
  if (editor && requestId === languageRequest) {
    editor.dispatch({ effects: languageSlot.reconfigure(extension) })
  }
}

onMounted(() => {
  editor = new EditorView({
    parent: editorHost.value,
    state: EditorState.create({
      doc: props.modelValue,
      extensions: [
        basicSetup,
        languageSlot.of([]),
        editableSlot.of(EditorView.editable.of(!props.readonly)),
        keymap.of([{ key: 'Mod-s', preventDefault: true, run: () => { emit('save'); return true } }]),
        EditorView.lineWrapping,
        EditorView.updateListener.of((update) => {
          if (update.docChanged) emit('update:modelValue', update.state.doc.toString())
        }),
      ],
    }),
  })
  applyLanguage(props.filename)
  editor.focus()
})

watch(() => props.modelValue, (value) => {
  if (!editor || value === editor.state.doc.toString()) return
  editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: value } })
})
watch(() => props.filename, applyLanguage)
watch(() => props.readonly, (value) => {
  editor?.dispatch({ effects: editableSlot.reconfigure(EditorView.editable.of(!value)) })
})

onBeforeUnmount(() => {
  languageRequest += 1
  editor?.destroy()
  editor = null
})
</script>

<style scoped>
.code-text-editor {
  height: min(68vh, 720px);
  min-height: 420px;
  overflow: hidden;
  border: 1px solid #dbe4f0;
  border-radius: 10px;
  background: #fff;
}
.code-text-editor :deep(.cm-editor) { height: 100%; font-size: 13px; }
.code-text-editor :deep(.cm-scroller) { overflow: auto; font-family: Consolas, "Cascadia Mono", "Liberation Mono", monospace; }
.code-text-editor :deep(.cm-gutters) { border-right-color: #e5eaf2; background: #f8fafc; color: #94a3b8; }
.code-text-editor :deep(.cm-activeLine) { background: rgb(59 130 246 / 6%); }
.code-text-editor :deep(.cm-activeLineGutter) { background: #eff6ff; }
.code-text-editor :deep(.cm-selectionBackground) { background: #cbd5e1; }
.code-text-editor :deep(.cm-editor.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground) { background: #93c5fd; }
</style>
