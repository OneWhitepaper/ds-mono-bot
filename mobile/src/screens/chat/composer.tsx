import * as Haptics from 'expo-haptics'
import * as ImagePicker from 'expo-image-picker'
import { manipulateAsync, SaveFormat } from 'expo-image-manipulator'
import { useRef, useState, useSyncExternalStore } from 'react'
import { ActivityIndicator, Image, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { noteInput } from '../../ui/avatar/host.ts'
import { t } from '../../ui/i18n.ts'
import { ArrowUpIcon, CloseIcon, PlusIcon, StopIcon } from '../../ui/icons.tsx'
import { radius, shadow, type as typeScale, type Palette } from '../../ui/tokens.ts'
import { enterHandler, submitProps } from './composer.enter'
import { draftRevision, draftTextOf, keepDraftText, subscribeDraftText } from './draft-text.ts'
import { composerTrigger, estimateCaret, insertChoice, pickerChoices, type Choice } from './composer-picker.ts'
import { documentsFit, MAX_DOCUMENTS, type DocumentAttachment } from './document-attachments.ts'
import { pickDocument } from './pick-document.ts'

// A photo ready to send: shown from `uri`, sent as base64 JPEG.
export interface Photo { uri: string; mediaType: string; data: string }

// Photos are made smaller on the phone before they go: the long side at most
// 2048 px as JPEG, which keeps one photo well under what the link carries in a
// message and is as much as the models look at.
const LONG_SIDE = 2048
async function prepare(asset: ImagePicker.ImagePickerAsset): Promise<Photo> {
  const long = Math.max(asset.width ?? 0, asset.height ?? 0)
  const resize = long > LONG_SIDE ? [{ resize: asset.width >= asset.height ? { width: LONG_SIDE } : { height: LONG_SIDE } }] : []
  const out = await manipulateAsync(asset.uri, resize, { compress: 0.82, format: SaveFormat.JPEG, base64: true })
  return { uri: out.uri, mediaType: 'image/jpeg', data: out.base64 ?? '' }
}

// The composer card: min height 44, radius 22 (18 when multi-line), level-1
// shadow; send is a 36px accent circle. While the Bot runs and the draft is
// empty a stop button shows instead of send. "+" adds photos when the
// computer takes them.
export function Composer({ chatKey, name, running, canStop, canAttach, canAttachFiles, sends, onSend, onCommand, mentions, commands, onStop, p }: {
  chatKey: string; name: string; running: boolean; canStop: boolean; canAttach: boolean; canAttachFiles: boolean
  sends: boolean
  onSend: (text: string, photos: Photo[], documents: DocumentAttachment[]) => Promise<void>
  onCommand: (text: string, attachmentCount: number) => Promise<boolean> | undefined
  mentions: Choice[]
  commands: Choice[]
  onStop: () => void
  p: Palette
}) {
  const text = useSyncExternalStore(subscribeDraftText, () => draftTextOf(chatKey))
  const [focused, setFocused] = useState(false)
  const [caret, setCaret] = useState(text.length)
  const [pickMuted, setPickMuted] = useState(false)
  const [selection, setSelection] = useState<{ start: number; end: number }>()
  const [photos, setPhotos] = useState<Photo[]>([])
  const [documents, setDocuments] = useState<DocumentAttachment[]>([])
  const [attachmentMenu, setAttachmentMenu] = useState(false)
  const [preparing, setPreparing] = useState(false)
  const picking = useRef(false)
  const [pickError, setPickError] = useState<string | null>(null)
  // Float above the home indicator (iOS) or the gesture bar (Android, drawn edge to
  // edge). The matching negative keyboardVerticalOffset in ChatView keeps the card
  // hugging the keyboard.
  const insets = useSafeAreaInsets()
  const bottom = Math.max(insets.bottom, 10)
  const draft = text.trim()
  const attachmentCount = photos.length + documents.length
  const ready = (draft !== '' || attachmentCount > 0) && !preparing
  const changeText = (value: string) => {
    keepDraftText(chatKey, value)
  }
  const trigger = focused && !pickMuted ? composerTrigger(text, caret, mentions) : null
  const suggestions = trigger ? pickerChoices(trigger, trigger.kind === 'mention' ? mentions : commands) : []
  const acceptChoice = (choice: Choice) => {
    if (!trigger) return
    const result = insertChoice(text, trigger, choice, mentions)
    setPickMuted(true)
    setCaret(result.caret)
    changeText(result.text)
    setSelection({ start: result.caret, end: result.caret })
  }
  // The message shows in the chat at once; the composer is free for the next one.
  const send = () => {
    if (!ready) return
    if (documents.length > 0 && !documentsFit(documents, photos)) {
      setPickError(t('Choose fewer attachments for this message.'))
      return
    }
    setPickMuted(true)
    const revision = draftRevision(chatKey)
    const command = onCommand(draft, attachmentCount)
    if (command !== undefined) {
      void command.then(accepted => {
        if (accepted && draftRevision(chatKey) === revision) changeText('')
      })
      return
    }
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
    setCaret(0)
    changeText('')
    setPhotos([])
    setDocuments([])
    setAttachmentMenu(false)
    setPickError(null)
    void onSend(draft, photos, documents)
  }
  const hasPicker = suggestions.length > 0
  const submit = () => {
    if (hasPicker) acceptChoice(suggestions[0])
    else send()
  }
  const pick = async (kind: 'photos' | 'file') => {
    if (picking.current) return
    picking.current = true
    setAttachmentMenu(false)
    setPickError(null)
    setPreparing(true)
    try {
      if (kind === 'file') {
        if (documents.length >= MAX_DOCUMENTS) throw new Error('A message can include up to 20 files.')
        const document = await pickDocument()
        if (document !== undefined) setDocuments(prev => [...prev, document])
        return
      }
      const result = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ['images'], allowsMultipleSelection: true, selectionLimit: 0, quality: 1, orderedSelection: true })
      if (result.canceled || result.assets.length === 0) return
      const ready = await Promise.all(result.assets.map(prepare))
      setPhotos(prev => [...prev, ...ready.filter(photo => photo.data !== '')])
    } catch (failure) {
      setPickError(t(failure instanceof Error ? failure.message : String(failure)))
    } finally {
      picking.current = false
      setPreparing(false)
    }
  }
  const canAdd = canAttach || canAttachFiles
  const multi = text.includes('\n') || text.length > 80 || attachmentCount > 0 || attachmentMenu
  return (
    <View style={{ marginBottom: bottom }}>
      {pickError !== null ? <Text style={[typeScale.small, { color: p.danger, textAlign: 'center', marginBottom: 4 }]}>{pickError}</Text> : null}
      {hasPicker ? (
        <ScrollView accessibilityLabel={t(trigger?.kind === 'mention' ? 'Bot mentions' : 'Chat commands')}
          keyboardShouldPersistTaps="always" style={[styles.picker, { backgroundColor: p.card, borderColor: p.line2 }]}>
          {suggestions.map(item => (
            <Pressable key={item.id} accessibilityRole="button" onPress={() => acceptChoice(item)}
              style={({ pressed }) => [styles.choice, pressed && { backgroundColor: p.hover }]}>
              <Text style={[typeScale.settingsRow, { color: p.ink, flexShrink: 1 }]} numberOfLines={1}>{item.label}</Text>
              <Text style={[typeScale.small, { color: p.ink3, flexShrink: 1 }]} numberOfLines={1}>
                {trigger?.kind === 'command' ? item.text : item.description}
              </Text>
            </Pressable>
          ))}
        </ScrollView>
      ) : null}
      <View style={[styles.card, { backgroundColor: p.card, borderRadius: multi ? radius.composerLong : radius.composer, borderColor: p.line2 }]}>
        {attachmentCount > 0 || preparing ? (
          <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ flexGrow: 0 }} contentContainerStyle={styles.photos} keyboardShouldPersistTaps="handled">
            {photos.map(photo => (
              <View key={photo.uri}>
                <Image source={{ uri: photo.uri }} style={[styles.photo, { backgroundColor: p.hover }]} />
                <Pressable accessibilityRole="button" accessibilityLabel={t('Remove')} hitSlop={8} onPress={() => setPhotos(prev => prev.filter(entry => entry !== photo))}
                  style={[styles.unpick, { backgroundColor: p.ink }]}>
                  <CloseIcon size={10} color={p.main} />
                </Pressable>
              </View>
            ))}
            {documents.map((file, index) => (
              <View key={`${file.name}:${index}`} style={[styles.document, { backgroundColor: p.hover }]}>
                <Text numberOfLines={2} style={[typeScale.small, { color: p.ink }]}>{file.name}</Text>
                <Pressable accessibilityRole="button" accessibilityLabel={t('Remove {name}', { name: file.name })} hitSlop={8}
                  onPress={() => setDocuments(prev => prev.filter(entry => entry !== file))} style={[styles.unpick, { backgroundColor: p.ink }]}>
                  <CloseIcon size={10} color={p.main} />
                </Pressable>
              </View>
            ))}
            {preparing ? <View style={[styles.photo, { backgroundColor: p.hover, alignItems: 'center', justifyContent: 'center' }]}><ActivityIndicator color={p.ink3} /></View> : null}
          </ScrollView>
        ) : null}
        {attachmentMenu && canAttach && canAttachFiles ? (
          <View style={styles.sources}>
            <Pressable accessibilityRole="button" style={styles.source} onPress={() => void pick('photos')}>
              <Text style={[typeScale.small, { color: p.accent }]}>{t('Add photos')}</Text>
            </Pressable>
            <Pressable accessibilityRole="button" style={styles.source} onPress={() => void pick('file')}>
              <Text style={[typeScale.small, { color: p.accent }]}>{t('Add file')}</Text>
            </Pressable>
          </View>
        ) : null}
        <View style={styles.line}>
          {canAdd ? (
            <Pressable accessibilityRole="button" disabled={preparing} accessibilityLabel={t(canAttach && canAttachFiles ? 'Add attachment' : canAttach ? 'Add photos' : 'Add file')}
              onPress={() => { if (canAttach && canAttachFiles) setAttachmentMenu(open => !open); else void pick(canAttach ? 'photos' : 'file') }} hitSlop={6} style={styles.attach}>
              <PlusIcon size={20} color={p.ink2} />
            </Pressable>
          ) : null}
          <TextInput value={text} selection={selection} onFocus={() => setFocused(true)} onBlur={() => { setFocused(false); setSelection(undefined) }}
            onChangeText={next => {
              noteInput()
              setAttachmentMenu(false)
              setPickMuted(false)
              setSelection(undefined)
              setCaret(estimateCaret(text, next, caret))
              changeText(next)
            }}
            onSelectionChange={({ nativeEvent: { selection: next } }) => {
              if (selection && selection.start !== next.start) return
              setCaret(next.end)
              if (selection) setSelection(undefined)
            }}
            placeholder={t('Message {name}', { name })} placeholderTextColor={p.ink3}
            multiline {...submitProps(sends || hasPicker)}
            onKeyPress={enterHandler(sends || hasPicker, submit, hasPicker ? () => setPickMuted(true) : undefined)}
            onSubmitEditing={sends || hasPicker ? submit : undefined}
            style={[styles.input, { color: p.ink, paddingLeft: canAdd ? 2 : 6 }]} accessibilityLabel={t('Message {name}', { name })} />
          {running && canStop && !ready
            ? <Pressable accessibilityRole="button" accessibilityLabel={t('Stop')} onPress={onStop} hitSlop={6}
                style={[styles.send, { backgroundColor: p.accent }]}>
                <StopIcon size={14} />
              </Pressable>
            : <Pressable accessibilityRole="button" accessibilityLabel={t('Send')} disabled={!ready} onPress={send} hitSlop={6}
                style={[styles.send, { backgroundColor: p.accent, opacity: ready ? 1 : 0.35 }]}>
                <ArrowUpIcon size={18} />
              </Pressable>}
        </View>
      </View>
    </View>
  )
}

const styles = StyleSheet.create({
  card: { marginHorizontal: 12, paddingHorizontal: 7.5, paddingVertical: 7.5, borderWidth: 0.5, ...shadow(1) },
  picker: { maxHeight: 192, marginHorizontal: 12, marginBottom: 6, borderWidth: 0.5, borderRadius: 12, ...shadow(1) },
  choice: { minHeight: 38, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8, paddingHorizontal: 14 },
  line: { flexDirection: 'row', alignItems: 'flex-end' },
  photos: { gap: 8, paddingHorizontal: 6, paddingTop: 6, paddingBottom: 8 },
  photo: { width: 64, height: 64, borderRadius: 12 },
  document: { width: 132, height: 64, borderRadius: 12, padding: 10, justifyContent: 'center' },
  sources: { flexDirection: 'row', paddingHorizontal: 8, gap: 14 },
  source: { minHeight: 38, justifyContent: 'center' },
  unpick: { position: 'absolute', top: -5, right: -5, width: 20, height: 20, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  attach: { width: 36, height: 36, alignItems: 'center', justifyContent: 'center' },
  input: { flex: 1, fontSize: 16, lineHeight: 22, paddingTop: 7, paddingBottom: 7, paddingRight: 6, maxHeight: 130 },
  send: { width: 36, height: 36, borderRadius: 18, alignItems: 'center', justifyContent: 'center' },
})
