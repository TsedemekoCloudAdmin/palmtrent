import React, { useState, useCallback, useRef } from 'react';
import {
  View, Text, TouchableOpacity, ScrollView, StyleSheet, StatusBar, ActivityIndicator,
  Alert, Image, TextInput, RefreshControl, KeyboardAvoidingView, Platform
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import MaterialIcons from 'react-native-vector-icons/MaterialIcons';
import * as ImagePicker from 'expo-image-picker';
import { pickDocument, isPdfFile, withCancelOption } from '../../utils/documentPicker';
import { useFocusEffect } from '@react-navigation/native';
import apiService from '../../services/apiService';
import {
  statusInfo, isDispute, needsReply, progressSteps, caseTitle, bookingReference,
  formatMoney, formatDate
} from './claimStatus';

const MAX_ATTACHMENTS = 5;
const NO_REPLY_STATUSES = ['withdrawn', 'closed'];

const partyLabel = (from, viewerRole) => {
  if (from === 'platform') return 'Palmtrent';
  if (from === 'provider') return 'Insurer';
  if (from === viewerRole) return 'You';
  return from === 'claimant' ? 'Claimant' : 'Other party';
};

// The latest thing Palmtrent asked for, from the review, the status note or the thread
const infoRequestText = (claim) => {
  if (claim?.review?.infoRequested) return claim.review.infoRequested;
  const note = [...(claim?.statusHistory || [])].reverse()
    .find((entry) => entry.status === 'additional_info_required' && entry.notes);
  if (note) return note.notes;
  const message = [...(claim?.communication || [])].reverse().find((entry) => entry.from === 'platform');
  return message?.message || '';
};

const resolutionText = (claim) => {
  const resolution = claim?.metadata?.escrowResolution;
  if (!resolution?.resolvedInFavorOf) return null;
  const myRole = claim.viewerRole === 'claimant' ? claim.claimant?.role : claim.respondent?.role;
  if (resolution.resolvedInFavorOf === 'split') {
    const shipper = Number(resolution.splitPercentage);
    const split = Number.isFinite(shipper)
      ? `Shipper ${shipper}% / transporter ${100 - shipper}%`
      : 'Shared between shipper and transporter';
    return { headline: 'Payment split between both parties', detail: split };
  }
  const favoursMe = myRole && resolution.resolvedInFavorOf === myRole;
  return {
    headline: favoursMe ? 'Decided in your favour' : `Decided in favour of the ${resolution.resolvedInFavorOf}`,
    detail: resolution.resolvedInFavorOf === 'shipper'
      ? 'The held payment goes back to the shipper.'
      : 'The held payment is released to the transporter.'
  };
};

const Row = ({ label, value }) => (value || value === 0 ? (
  <View style={styles.row}>
    <Text style={styles.rowLabel}>{label}</Text>
    <Text style={styles.rowValue}>{value}</Text>
  </View>
) : null);

const ClaimDetailScreen = ({ navigation, route }) => {
  const claimId = route?.params?.claimId;
  const scrollRef = useRef(null);
  const inputRef = useRef(null);
  const [claim, setClaim] = useState(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [attachments, setAttachments] = useState([]);
  const [sending, setSending] = useState(false);
  const [submittingDraft, setSubmittingDraft] = useState(false);

  const load = useCallback(async () => {
    if (!claimId) {
      setError('This case could not be found.');
      setLoading(false);
      return;
    }
    try {
      setError('');
      const response = await apiService.getClaimById(claimId);
      setClaim(response?.data || null);
    } catch (e) {
      setError(e.message || 'Could not load this case.');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [claimId]);

  useFocusEffect(useCallback(() => { load(); }, [load]));

  const onRefresh = () => { setRefreshing(true); load(); };

  const pickAttachment = async (fromCamera) => {
    if (attachments.length >= MAX_ATTACHMENTS) {
      Alert.alert('Limit reached', `You can attach up to ${MAX_ATTACHMENTS} files per message.`);
      return;
    }
    try {
      const perm = fromCamera
        ? await ImagePicker.requestCameraPermissionsAsync()
        : await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (perm.status !== 'granted') {
        Alert.alert('Permission required', 'Please allow access to add photos or documents.');
        return;
      }
      const result = fromCamera
        ? await ImagePicker.launchCameraAsync({ quality: 0.7 })
        : await ImagePicker.launchImageLibraryAsync({ quality: 0.7 });
      if (result.canceled || !result.assets?.length) return;
      const asset = result.assets[0];
      setAttachments((prev) => [...prev, {
        uri: asset.uri,
        fileName: asset.fileName || `claim-${Date.now()}.jpg`,
        mimeType: asset.mimeType || 'image/jpeg'
      }].slice(0, MAX_ATTACHMENTS));
    } catch (e) {
      Alert.alert('Error', 'Could not open the camera or gallery.');
    }
  };

  const pickDocumentAttachment = async () => {
    if (attachments.length >= MAX_ATTACHMENTS) {
      Alert.alert('Limit reached', `You can attach up to ${MAX_ATTACHMENTS} files per message.`);
      return;
    }
    try {
      const file = await pickDocument();
      if (file) setAttachments((prev) => [...prev, file].slice(0, MAX_ATTACHMENTS));
    } catch (e) {
      Alert.alert('Document', e.message || 'Could not attach that file.');
    }
  };

  const chooseAttachment = () => {
    Alert.alert('Add a photo or document', 'Take a photo, pick one from your gallery, or attach a PDF.', withCancelOption([
      { text: 'Take photo', onPress: () => pickAttachment(true) },
      { text: 'Gallery', onPress: () => pickAttachment(false) },
      { text: 'PDF / document', onPress: pickDocumentAttachment }
    ]), { cancelable: true });
  };

  const send = async () => {
    const text = message.trim();
    if (!text && !attachments.length) {
      Alert.alert('Nothing to send', 'Write a message or attach a photo or document.');
      return;
    }
    setSending(true);
    try {
      // Files are stored as claim documents (so Palmtrent and the insurer
      // package see them) and referenced from the message.
      const uploaded = [];
      for (const file of attachments) {
        const stored = await apiService.uploadClaimFile(file);
        await apiService.uploadClaimDocument(claimId, {
          documentType: 'other',
          documentName: stored.name,
          documentUrl: stored.url
        });
        uploaded.push(stored);
      }
      await apiService.addClaimMessage(
        claimId,
        text || `Sent ${uploaded.length} file${uploaded.length === 1 ? '' : 's'}`,
        uploaded
      );
      setMessage('');
      setAttachments([]);
      await load();
      setTimeout(() => scrollRef.current?.scrollToEnd({ animated: true }), 300);
    } catch (e) {
      Alert.alert('Not sent', e.message || 'Your reply could not be sent. Please try again.');
      // Already-uploaded files stay on the case; reload so they show
      load();
    } finally {
      setSending(false);
    }
  };

  // Drafts (claims created without submitting) need at least one photo first
  const submitDraft = async () => {
    setSubmittingDraft(true);
    try {
      await apiService.submitClaim(claimId);
      await load();
    } catch (e) {
      Alert.alert('Not submitted', e.message || 'The claim could not be submitted. Please try again.');
    } finally {
      setSubmittingDraft(false);
    }
  };

  const header = (
    <View style={styles.header}>
      <TouchableOpacity onPress={() => navigation.goBack()} accessibilityLabel="Back">
        <MaterialIcons name="arrow-back" size={24} color="#fff" />
      </TouchableOpacity>
      <Text style={styles.headerTitle} numberOfLines={1}>{claim?.claimReference || 'Case details'}</Text>
      <View style={{ width: 24 }} />
    </View>
  );

  if (loading) {
    return (
      <SafeAreaView edges={['top', 'left', 'right', 'bottom']} style={styles.container}>
        <StatusBar barStyle="light-content" backgroundColor="#0C2D48" />
        {header}
        <View style={styles.center}><ActivityIndicator size="large" color="#0C2D48" /></View>
      </SafeAreaView>
    );
  }

  if (error || !claim) {
    return (
      <SafeAreaView edges={['top', 'left', 'right', 'bottom']} style={styles.container}>
        <StatusBar barStyle="light-content" backgroundColor="#0C2D48" />
        {header}
        <ScrollView
          contentContainerStyle={styles.errorWrap}
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} />}
        >
          <MaterialIcons name="cloud-off" size={48} color="#94a3b8" />
          <Text style={styles.emptyTitle}>Could not load this case</Text>
          <Text style={styles.emptyText}>{error || 'This case could not be found.'}</Text>
          <TouchableOpacity style={styles.retryBtn} onPress={() => { setLoading(true); load(); }}>
            <Text style={styles.retryText}>Try again</Text>
          </TouchableOpacity>
        </ScrollView>
      </SafeAreaView>
    );
  }

  const dispute = isDispute(claim);
  const info = statusInfo(claim);
  const { steps, current } = progressSteps(claim);
  const reference = bookingReference(claim);
  const isRespondent = claim.viewerRole === 'respondent';
  const replyNeeded = needsReply(claim);
  const infoRequest = claim.status === 'additional_info_required' ? infoRequestText(claim) : '';
  const decision = claim.insurer?.decision;
  const payment = claim.insurer?.payment;
  const resolution = dispute ? resolutionText(claim) : null;
  const canReply = !NO_REPLY_STATUSES.includes(claim.status);
  const history = [...(claim.statusHistory || [])].reverse();
  const otherParty = isRespondent ? claim.claimant : claim.respondent;
  const failedStep = ['rejected', 'insurer_rejected'].includes(claim.status);
  const canSubmitDraft = !dispute && claim.status === 'draft' && claim.viewerRole === 'claimant';

  return (
    <SafeAreaView edges={['top', 'left', 'right', 'bottom']} style={styles.container}>
      <StatusBar barStyle="light-content" backgroundColor="#0C2D48" />
      {header}
      <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <ScrollView
          ref={scrollRef}
          contentContainerStyle={styles.content}
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} />}
          keyboardShouldPersistTaps="handled"
        >
          {/* Summary */}
          <View style={styles.card}>
            <Text style={styles.kind}>{dispute ? 'Platform dispute' : 'Insurance claim'}</Text>
            <Text style={styles.title}>{caseTitle(claim)}</Text>
            <View style={[styles.statusPill, { backgroundColor: info.bg }]}>
              <MaterialIcons name={info.icon} size={16} color={info.color} />
              <Text style={[styles.statusText, { color: info.color }]}>{info.label}</Text>
            </View>
            <Row label="Reference" value={claim.claimReference} />
            <Row label="Booking" value={reference} />
            <Row
              label={isRespondent ? 'Filed by' : 'Against'}
              value={otherParty ? [otherParty.name, otherParty.role && `(${otherParty.role})`].filter(Boolean).join(' ') : ''}
            />
            {isRespondent && <Text style={styles.roleNote}>This case was filed about a job you were part of.</Text>}
            <Row label="Filed" value={formatDate(claim.timeline?.submittedAt || claim.createdAt)} />
            <Row label="Last updated" value={formatDate(claim.updatedAt, true)} />
          </View>

          {/* Info request */}
          {claim.status === 'additional_info_required' && (
            <View style={[styles.card, styles.requestCard]}>
              <View style={styles.requestHead}>
                <MaterialIcons name="priority-high" size={20} color="#c2410c" />
                <Text style={styles.requestTitle}>
                  {replyNeeded ? 'Palmtrent needs more information' : 'Palmtrent asked the claimant for more information'}
                </Text>
              </View>
              {infoRequest ? <Text style={styles.requestText}>{infoRequest}</Text> : null}
              {replyNeeded && canReply && (
                <TouchableOpacity
                  style={styles.requestBtn}
                  onPress={() => {
                    scrollRef.current?.scrollToEnd({ animated: true });
                    setTimeout(() => inputRef.current?.focus(), 300);
                  }}
                >
                  <MaterialIcons name="reply" size={18} color="#fff" />
                  <Text style={styles.requestBtnText}>Reply or attach files</Text>
                </TouchableOpacity>
              )}
            </View>
          )}

          {/* Progress and next step */}
          <View style={styles.card}>
            <Text style={styles.cardTitle}>Progress</Text>
            <View style={styles.stepper}>
              {steps.map((step, index) => {
                const done = current >= 0 && index < current;
                const active = index === current;
                const color = active && failedStep ? '#b91c1c' : (done || active ? '#0C2D48' : '#cbd5e1');
                return (
                  <View key={step.key} style={styles.step}>
                    <View style={[styles.stepDot, { backgroundColor: done || active ? color : '#fff', borderColor: color }]}>
                      {done && <MaterialIcons name="check" size={12} color="#fff" />}
                    </View>
                    <Text style={[styles.stepLabel, (done || active) && styles.stepLabelActive]}>{step.label}</Text>
                  </View>
                );
              })}
            </View>
            {info.next ? (
              <View style={styles.nextBox}>
                <Text style={styles.nextTitle}>What happens next</Text>
                <Text style={styles.nextText}>{info.next}</Text>
              </View>
            ) : null}
            {canSubmitDraft ? (
              <TouchableOpacity style={[styles.requestBtn, submittingDraft && { opacity: 0.6 }]} onPress={submitDraft} disabled={submittingDraft}>
                {submittingDraft ? <ActivityIndicator color="#fff" /> : (
                  <>
                    <MaterialIcons name="send" size={18} color="#fff" />
                    <Text style={styles.requestBtnText}>Submit claim</Text>
                  </>
                )}
              </TouchableOpacity>
            ) : null}
          </View>

          {/* Amounts */}
          {(claim.cargo?.claimedValue || claim.settlement?.approvedAmount || payment?.amount) ? (
            <View style={styles.card}>
              <Text style={styles.cardTitle}>Amounts</Text>
              <Row label="Claimed" value={claim.cargo?.claimedValue ? formatMoney(claim.cargo.claimedValue) : ''} />
              <Row label="Approved" value={claim.settlement?.approvedAmount ? formatMoney(claim.settlement.approvedAmount) : ''} />
              <Row label="Excess deducted" value={claim.settlement?.excessDeducted ? formatMoney(claim.settlement.excessDeducted) : ''} />
              <Row
                label={dispute ? 'Paid out' : 'Paid by insurer'}
                value={payment?.amount
                  ? formatMoney(payment.amount, payment.currency || 'USD')
                  : (claim.settlement?.paidAt && claim.settlement?.netPayment ? formatMoney(claim.settlement.netPayment) : '')}
              />
            </View>
          ) : null}

          {/* Insurer decision and payment */}
          {!dispute && (decision?.outcome || payment?.amount || claim.insurer?.claimReference) ? (
            <View style={styles.card}>
              <Text style={styles.cardTitle}>Insurer</Text>
              <Row label="Insurer" value={claim.insurer?.providerName || claim.policy?.providerName} />
              <Row label="Insurer reference" value={claim.insurer?.claimReference} />
              {decision?.outcome ? (
                <>
                  <Row
                    label="Decision"
                    value={{ approved: 'Approved', partially_approved: 'Partly approved', rejected: 'Rejected' }[decision.outcome]}
                  />
                  <Row label="Approved amount" value={decision.outcome !== 'rejected' ? formatMoney(decision.approvedAmount) : ''} />
                  <Row label="Decided on" value={formatDate(decision.decidedAt)} />
                  {decision.reason ? <Text style={styles.reason}>{decision.reason}</Text> : null}
                </>
              ) : null}
              {payment?.amount ? (
                <View style={styles.paidBox}>
                  <MaterialIcons name="payments" size={18} color="#15803d" />
                  <View style={{ flex: 1 }}>
                    <Text style={styles.paidTitle}>Paid {formatMoney(payment.amount, payment.currency || 'USD')}</Text>
                    <Text style={styles.paidText}>
                      {[formatDate(payment.paidAt), payment.method && String(payment.method).replace(/_/g, ' '), payment.reference && `Ref ${payment.reference}`]
                        .filter(Boolean).join('  ·  ')}
                    </Text>
                  </View>
                </View>
              ) : null}
            </View>
          ) : null}

          {/* Dispute outcome */}
          {dispute && resolution ? (
            <View style={styles.card}>
              <Text style={styles.cardTitle}>Outcome</Text>
              <Text style={styles.outcomeHeadline}>{resolution.headline}</Text>
              <Text style={styles.outcomeDetail}>{resolution.detail}</Text>
              {claim.metadata.escrowResolution.resolution ? (
                <Text style={styles.reason}>{claim.metadata.escrowResolution.resolution}</Text>
              ) : null}
              <Row label="Decided on" value={formatDate(claim.metadata.escrowResolution.resolvedAt)} />
            </View>
          ) : null}

          {/* Rejection */}
          {claim.rejection?.reason && ['rejected'].includes(claim.status) ? (
            <View style={styles.card}>
              <Text style={styles.cardTitle}>{dispute ? 'Why it was not upheld' : 'Why it was not sent to the insurer'}</Text>
              <Text style={styles.reason}>{claim.rejection.reason}</Text>
            </View>
          ) : null}

          {/* What was reported */}
          <View style={styles.card}>
            <Text style={styles.cardTitle}>What was reported</Text>
            {claim.incident?.description ? <Text style={styles.body}>{claim.incident.description}</Text> : null}
            <Row label="Date" value={formatDate(claim.incident?.dateOccurred)} />
            <Row label="Where" value={claim.incident?.locationDescription} />
          </View>

          {/* Timeline */}
          <View style={styles.card}>
            <Text style={styles.cardTitle}>Timeline</Text>
            {history.length ? history.map((entry, index) => {
              const label = statusInfo({ ...claim, status: entry.status }).label;
              return (
                <View key={entry._id || `${entry.status}-${index}`} style={styles.timelineItem}>
                  <View style={[styles.timelineDot, index === 0 && styles.timelineDotActive]} />
                  <View style={{ flex: 1 }}>
                    <Text style={styles.timelineLabel}>{label}</Text>
                    <Text style={styles.timelineDate}>{formatDate(entry.changedAt, true)}</Text>
                    {entry.notes ? <Text style={styles.timelineNote}>{entry.notes}</Text> : null}
                  </View>
                </View>
              );
            }) : <Text style={styles.muted}>No status changes yet.</Text>}
          </View>

          {/* Documents */}
          <View style={styles.card}>
            <Text style={styles.cardTitle}>Your files</Text>
            {(claim.documents || []).length ? claim.documents.map((doc, index) => (
              <View key={doc._id || `${doc.url}-${index}`} style={styles.docRow}>
                <MaterialIcons name={/\.pdf$/i.test(doc.url || '') ? 'picture-as-pdf' : 'image'} size={18} color="#475569" />
                <Text style={styles.docName} numberOfLines={1}>{doc.name || 'File'}</Text>
                <Text style={styles.docDate}>{formatDate(doc.uploadedAt)}</Text>
              </View>
            )) : <Text style={styles.muted}>No files yet.</Text>}
            {claim.hiddenDocumentCount ? (
              <Text style={styles.mutedSmall}>
                {isRespondent
                  ? `The claimant shared ${claim.hiddenDocumentCount} file(s) with Palmtrent. The dispute desk shares what is relevant with you.`
                  : `The other party shared ${claim.hiddenDocumentCount} file(s) with Palmtrent.`}
              </Text>
            ) : null}
          </View>

          {/* Messages */}
          <View style={styles.card}>
            <Text style={styles.cardTitle}>Messages with Palmtrent</Text>
            {(claim.communication || []).length ? claim.communication.map((entry, index) => {
              const mine = entry.from === claim.viewerRole;
              return (
                <View key={entry._id || index} style={[styles.bubble, mine ? styles.bubbleMine : styles.bubbleTheirs]}>
                  <Text style={[styles.bubbleFrom, mine && styles.bubbleFromMine]}>{partyLabel(entry.from, claim.viewerRole)}</Text>
                  {entry.message ? <Text style={[styles.bubbleText, mine && styles.bubbleTextMine]}>{entry.message}</Text> : null}
                  {(entry.attachments || []).map((file, i) => (
                    <View key={`${file.url}-${i}`} style={styles.bubbleFile}>
                      <MaterialIcons name="attach-file" size={14} color={mine ? '#e2e8f0' : '#475569'} />
                      <Text style={[styles.bubbleFileText, mine && styles.bubbleTextMine]} numberOfLines={1}>{file.name || 'File'}</Text>
                    </View>
                  ))}
                  <Text style={[styles.bubbleDate, mine && styles.bubbleFromMine]}>{formatDate(entry.sentAt, true)}</Text>
                </View>
              );
            }) : <Text style={styles.muted}>No messages yet. Palmtrent will post updates and questions here.</Text>}
            {claim.respondent ? (
              <Text style={styles.mutedSmall}>Only you and Palmtrent see your messages; the other party does not. Palmtrent's messages are visible to both parties.</Text>
            ) : null}
          </View>

          {/* Composer */}
          {canReply ? (
            <View style={[styles.card, replyNeeded && styles.composerHighlight]}>
              <Text style={styles.cardTitle}>{replyNeeded ? 'Reply to Palmtrent' : 'Send a message'}</Text>
              <TextInput
                ref={inputRef}
                style={styles.input}
                placeholder={replyNeeded ? 'Answer the request above…' : 'Write to Palmtrent…'}
                placeholderTextColor="#94a3b8"
                value={message}
                onChangeText={setMessage}
                multiline
                maxLength={4000}
                editable={!sending}
              />
              {attachments.length ? (
                <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.thumbs}>
                  {attachments.map((file, index) => (
                    <View key={`${file.uri}-${index}`} style={styles.thumbWrap}>
                      {isPdfFile(file) ? (
                        <View style={[styles.thumb, styles.docThumb]}>
                          <MaterialIcons name="picture-as-pdf" size={24} color="#b91c1c" />
                          <Text style={styles.docThumbText} numberOfLines={2}>{file.fileName}</Text>
                        </View>
                      ) : (
                        <Image source={{ uri: file.uri }} style={styles.thumb} />
                      )}
                      {!sending && (
                        <TouchableOpacity
                          style={styles.thumbRemove}
                          onPress={() => setAttachments((prev) => prev.filter((_, i) => i !== index))}
                          accessibilityLabel="Remove attachment"
                        >
                          <MaterialIcons name="close" size={14} color="#fff" />
                        </TouchableOpacity>
                      )}
                    </View>
                  ))}
                </ScrollView>
              ) : null}
              <View style={styles.composerActions}>
                <TouchableOpacity style={styles.attachBtn} onPress={chooseAttachment} disabled={sending}>
                  <MaterialIcons name="add-a-photo" size={18} color="#0C2D48" />
                  <Text style={styles.attachText}>Attach</Text>
                </TouchableOpacity>
                <TouchableOpacity style={[styles.sendBtn, sending && { opacity: 0.6 }]} onPress={send} disabled={sending}>
                  {sending ? <ActivityIndicator color="#fff" /> : (
                    <>
                      <MaterialIcons name="send" size={18} color="#fff" />
                      <Text style={styles.sendText}>Send</Text>
                    </>
                  )}
                </TouchableOpacity>
              </View>
            </View>
          ) : null}
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#f1f5f9' },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', backgroundColor: '#0C2D48', paddingHorizontal: 16, paddingVertical: 14 },
  headerTitle: { color: '#fff', fontSize: 18, fontWeight: '800', flex: 1, textAlign: 'center', marginHorizontal: 8 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  errorWrap: { flexGrow: 1, alignItems: 'center', paddingTop: 60, paddingHorizontal: 24 },
  emptyTitle: { fontSize: 17, fontWeight: '800', color: '#0f172a', marginTop: 12 },
  emptyText: { fontSize: 14, color: '#64748b', textAlign: 'center', marginTop: 6, lineHeight: 20 },
  retryBtn: { marginTop: 16, backgroundColor: '#F37021', paddingHorizontal: 20, paddingVertical: 10, borderRadius: 12 },
  retryText: { color: '#fff', fontWeight: '800' },
  content: { padding: 16, paddingBottom: 32 },
  card: { backgroundColor: '#fff', borderRadius: 16, padding: 16, marginBottom: 12, borderWidth: 1, borderColor: '#e2e8f0' },
  cardTitle: { fontSize: 15, fontWeight: '800', color: '#0f172a', marginBottom: 10 },
  kind: { fontSize: 12, fontWeight: '800', color: '#64748b', textTransform: 'uppercase', letterSpacing: 0.5 },
  title: { fontSize: 18, fontWeight: '800', color: '#0f172a', marginTop: 4, textTransform: 'capitalize' },
  statusPill: { flexDirection: 'row', alignItems: 'center', alignSelf: 'flex-start', gap: 6, borderRadius: 999, paddingHorizontal: 12, paddingVertical: 6, marginTop: 10, marginBottom: 8 },
  statusText: { fontWeight: '800', fontSize: 13 },
  row: { flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 6, borderBottomWidth: 1, borderBottomColor: '#f1f5f9' },
  rowLabel: { color: '#64748b', fontSize: 13, marginRight: 12 },
  rowValue: { color: '#0f172a', fontSize: 13, fontWeight: '700', flexShrink: 1, textAlign: 'right', textTransform: 'none' },
  roleNote: { color: '#475569', fontSize: 12, marginTop: 6 },
  requestCard: { backgroundColor: '#fff7ed', borderColor: '#fdba74', borderWidth: 1.5 },
  requestHead: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  requestTitle: { fontSize: 15, fontWeight: '800', color: '#9a3412', flex: 1 },
  requestText: { color: '#7c2d12', fontSize: 14, lineHeight: 20, marginTop: 8 },
  requestBtn: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, backgroundColor: '#F37021', minHeight: 44, borderRadius: 12, marginTop: 12 },
  requestBtnText: { color: '#fff', fontWeight: '800' },
  stepper: { flexDirection: 'row', justifyContent: 'space-between' },
  step: { flex: 1, alignItems: 'center' },
  stepDot: { width: 20, height: 20, borderRadius: 10, borderWidth: 2, alignItems: 'center', justifyContent: 'center' },
  stepLabel: { fontSize: 11, color: '#94a3b8', marginTop: 6, textAlign: 'center' },
  stepLabelActive: { color: '#0f172a', fontWeight: '700' },
  nextBox: { backgroundColor: '#f8fafc', borderRadius: 12, padding: 12, marginTop: 14 },
  nextTitle: { fontSize: 13, fontWeight: '800', color: '#0C2D48', marginBottom: 4 },
  nextText: { fontSize: 14, color: '#334155', lineHeight: 20 },
  reason: { fontSize: 14, color: '#334155', lineHeight: 20, marginTop: 8, fontStyle: 'italic' },
  paidBox: { flexDirection: 'row', gap: 10, alignItems: 'center', backgroundColor: '#dcfce7', borderRadius: 12, padding: 12, marginTop: 12 },
  paidTitle: { color: '#15803d', fontWeight: '800', fontSize: 14 },
  paidText: { color: '#166534', fontSize: 12, marginTop: 2 },
  outcomeHeadline: { fontSize: 16, fontWeight: '800', color: '#0f172a' },
  outcomeDetail: { fontSize: 14, color: '#334155', marginTop: 4 },
  body: { fontSize: 14, color: '#334155', lineHeight: 20, marginBottom: 6 },
  timelineItem: { flexDirection: 'row', gap: 10, paddingVertical: 6 },
  timelineDot: { width: 10, height: 10, borderRadius: 5, backgroundColor: '#cbd5e1', marginTop: 5 },
  timelineDotActive: { backgroundColor: '#F37021' },
  timelineLabel: { fontSize: 14, fontWeight: '700', color: '#0f172a' },
  timelineDate: { fontSize: 12, color: '#64748b' },
  timelineNote: { fontSize: 13, color: '#334155', marginTop: 2 },
  muted: { color: '#64748b', fontSize: 13 },
  mutedSmall: { color: '#64748b', fontSize: 12, marginTop: 8, lineHeight: 17 },
  docRow: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 6 },
  docName: { flex: 1, color: '#0f172a', fontSize: 13 },
  docDate: { color: '#64748b', fontSize: 12 },
  bubble: { borderRadius: 14, padding: 10, marginBottom: 8, maxWidth: '88%' },
  bubbleMine: { backgroundColor: '#0C2D48', alignSelf: 'flex-end' },
  bubbleTheirs: { backgroundColor: '#f1f5f9', alignSelf: 'flex-start' },
  bubbleFrom: { fontSize: 11, fontWeight: '800', color: '#475569', marginBottom: 2 },
  bubbleFromMine: { color: '#cbd5e1' },
  bubbleText: { fontSize: 14, color: '#0f172a', lineHeight: 19 },
  bubbleTextMine: { color: '#fff' },
  bubbleFile: { flexDirection: 'row', alignItems: 'center', gap: 4, marginTop: 4 },
  bubbleFileText: { fontSize: 12, color: '#334155', flexShrink: 1 },
  bubbleDate: { fontSize: 10, color: '#64748b', marginTop: 4, textAlign: 'right' },
  composerHighlight: { borderColor: '#fdba74', borderWidth: 1.5 },
  input: { minHeight: 80, maxHeight: 180, borderWidth: 1, borderColor: '#e2e8f0', borderRadius: 12, padding: 12, fontSize: 14, color: '#0f172a', textAlignVertical: 'top', backgroundColor: '#f8fafc' },
  thumbs: { marginTop: 10 },
  thumbWrap: { marginRight: 8 },
  thumb: { width: 64, height: 64, borderRadius: 10, backgroundColor: '#e2e8f0' },
  docThumb: { alignItems: 'center', justifyContent: 'center', padding: 4 },
  docThumbText: { fontSize: 9, color: '#334155', textAlign: 'center', marginTop: 2 },
  thumbRemove: { position: 'absolute', top: -6, right: -6, width: 22, height: 22, borderRadius: 11, backgroundColor: '#0f172a', alignItems: 'center', justifyContent: 'center' },
  composerActions: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginTop: 12 },
  attachBtn: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 14, minHeight: 44, borderRadius: 12, borderWidth: 1, borderColor: '#cbd5e1' },
  attachText: { color: '#0C2D48', fontWeight: '800' },
  sendBtn: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, backgroundColor: '#F37021', minHeight: 44, minWidth: 110, borderRadius: 12, paddingHorizontal: 18 },
  sendText: { color: '#fff', fontWeight: '800' }
});

export default ClaimDetailScreen;
