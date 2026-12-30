// Cross-border documents for one booking after it was created: what each
// required document's status is, and a way to upload missing or rejected ones.
// When admin requires uploads before pickup, the driver cannot collect the load
// until this screen shows every document as uploaded.
import React, { useState, useEffect, useCallback } from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  ScrollView,
  StyleSheet,
  StatusBar,
  Alert,
  ActivityIndicator,
  Linking
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import MaterialIcons from 'react-native-vector-icons/MaterialIcons';
import * as ImagePicker from 'expo-image-picker';
import apiService from '../../services/apiService';
import { pickDocument, withCancelOption } from '../../utils/documentPicker';

const STATUS_LABELS = {
  uploaded: 'Uploaded, awaiting review',
  verified: 'Verified',
  rejected: 'Rejected, upload a new copy',
  pending: 'Not uploaded'
};

const CrossBorderDocumentsScreen = ({ navigation, route }) => {
  const bookingId = route.params?.bookingId;
  const [booking, setBooking] = useState(null);
  const [compliance, setCompliance] = useState(null);
  const [loading, setLoading] = useState(true);
  const [uploadingKey, setUploadingKey] = useState(null);

  const load = useCallback(async () => {
    if (!bookingId) {
      setLoading(false);
      return;
    }
    try {
      setLoading(true);
      const [bookingResponse, complianceResponse] = await Promise.all([
        apiService.request(`/bookings/${bookingId}`),
        apiService.getCrossBorderCompliance(bookingId)
      ]);
      setBooking(bookingResponse.data || bookingResponse.booking || null);
      setCompliance(complianceResponse.data || null);
    } catch (error) {
      console.error('Load cross-border documents error:', error);
      Alert.alert('Could not load documents', error.message || 'Please try again.');
    } finally {
      setLoading(false);
    }
  }, [bookingId]);

  useEffect(() => {
    load();
  }, [load]);

  // The destination checklist captured at booking, or the required keys alone
  const checklist = (booking?.crossBorder?.requiredDocumentList || []).length
    ? booking.crossBorder.requiredDocumentList.filter(doc => doc.required !== false)
    : (compliance?.required || []).map(key => ({ key, name: String(key).replace(/([A-Z])/g, ' $1').replace(/_/g, ' ') }));
  const documents = compliance?.documents || [];

  const statusOf = (key) => {
    const copies = documents.filter(doc => doc.type === key);
    if (copies.some(doc => doc.status === 'verified')) return 'verified';
    if (copies.some(doc => doc.status === 'uploaded')) return 'uploaded';
    if (copies.some(doc => doc.status === 'rejected')) return 'rejected';
    return 'pending';
  };

  const upload = async (doc, file) => {
    try {
      setUploadingKey(doc.key);
      await apiService.uploadCrossBorderDocument(bookingId, { type: doc.key, name: doc.name, file });
      await load();
      Alert.alert('Uploaded', `${doc.name} was added to this booking.`);
    } catch (error) {
      Alert.alert('Upload failed', error.message || 'Unable to upload the document.');
    } finally {
      setUploadingKey(null);
    }
  };

  const uploadPhoto = async (doc, fromCamera) => {
    const permission = fromCamera
      ? await ImagePicker.requestCameraPermissionsAsync()
      : await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (permission.status !== 'granted') {
      Alert.alert('Permission required', 'Please allow access to capture or select the document.');
      return;
    }
    const result = fromCamera
      ? await ImagePicker.launchCameraAsync({ quality: 0.7 })
      : await ImagePicker.launchImageLibraryAsync({ quality: 0.7 });
    if (result.canceled || !result.assets?.length) return;
    const asset = result.assets[0];
    await upload(doc, {
      uri: asset.uri,
      fileName: asset.fileName || `${doc.key}-${Date.now()}.jpg`,
      mimeType: asset.mimeType || 'image/jpeg'
    });
  };

  const uploadPdf = async (doc) => {
    try {
      const file = await pickDocument();
      if (file) await upload(doc, file);
    } catch (error) {
      Alert.alert('Attach failed', error.message || 'Unable to attach the document.');
    }
  };

  const chooseSource = (doc) => {
    Alert.alert(doc.name, 'Upload this document', withCancelOption([
      { text: 'Take Photo', onPress: () => uploadPhoto(doc, true) },
      { text: 'Gallery', onPress: () => uploadPhoto(doc, false) },
      { text: 'PDF file', onPress: () => uploadPdf(doc) }
    ]), { cancelable: true });
  };

  return (
    <SafeAreaView edges={['top', 'left', 'right', 'bottom']} style={styles.container}>
      <StatusBar barStyle="light-content" backgroundColor="#0C2D48" />
      <View style={styles.header}>
        <TouchableOpacity style={styles.backButton} onPress={() => navigation.goBack()}>
          <MaterialIcons name="arrow-back" size={24} color="white" />
        </TouchableOpacity>
        <Text style={styles.headerTitle}>Cross-Border Documents</Text>
        <View style={{ width: 24 }} />
      </View>

      <ScrollView contentContainerStyle={styles.content}>
        {compliance && (
          <View style={[styles.banner, compliance.ready ? styles.bannerReady : styles.bannerMissing]}>
            <MaterialIcons
              name={compliance.ready ? 'check-circle' : 'warning'}
              size={20}
              color={compliance.ready ? '#166534' : '#92400e'}
            />
            <Text style={[styles.bannerText, { color: compliance.ready ? '#166534' : '#92400e' }]}>
              {compliance.ready
                ? 'All required documents are uploaded.'
                : compliance.blocksPickup
                  ? 'The driver cannot collect this load until every document below is uploaded.'
                  : 'Upload the missing documents, or hand paper copies to the driver at pickup.'}
            </Text>
          </View>
        )}

        {checklist.map((doc) => {
          const status = statusOf(doc.key);
          const copies = documents.filter(item => item.type === doc.key && item.url);
          const isUploading = uploadingKey === doc.key;
          const needsUpload = status === 'pending' || status === 'rejected';
          return (
            <View key={doc.key} style={styles.card}>
              <View style={styles.cardHeader}>
                <MaterialIcons
                  name={status === 'verified' ? 'verified' : needsUpload ? 'error-outline' : 'description'}
                  size={22}
                  color={status === 'verified' ? '#16a34a' : needsUpload ? '#d97706' : '#0C2D48'}
                />
                <View style={styles.cardHeaderText}>
                  <Text style={styles.cardTitle}>{doc.name}</Text>
                  <Text style={styles.cardHint}>{STATUS_LABELS[status]}</Text>
                </View>
              </View>

              {copies.map((item, index) => (
                <TouchableOpacity key={item._id || index} style={styles.docRow} onPress={() => Linking.openURL(item.url)}>
                  <MaterialIcons name="attach-file" size={18} color="#374151" />
                  <Text style={styles.docRowText} numberOfLines={1}>
                    {item.name || doc.name}{item.status === 'rejected' && item.notes ? ` • ${item.notes}` : ''}
                  </Text>
                  <MaterialIcons name="open-in-new" size={16} color="#6b7280" />
                </TouchableOpacity>
              ))}

              {status !== 'verified' && (
                <TouchableOpacity
                  style={styles.uploadButton}
                  onPress={() => chooseSource(doc)}
                  disabled={isUploading || !bookingId}
                >
                  {isUploading ? (
                    <ActivityIndicator size="small" color="#0C2D48" />
                  ) : (
                    <>
                      <MaterialIcons name="upload-file" size={18} color="#0C2D48" />
                      <Text style={styles.uploadButtonText}>
                        {needsUpload ? `Upload ${doc.name}` : 'Replace this copy'}
                      </Text>
                    </>
                  )}
                </TouchableOpacity>
              )}
            </View>
          );
        })}

        {!loading && checklist.length === 0 && (
          <Text style={styles.intro}>This booking has no required cross-border documents.</Text>
        )}

        {loading && (
          <View style={styles.loadingRow}>
            <ActivityIndicator size="small" color="#0C2D48" />
            <Text style={styles.loadingText}>Loading documents…</Text>
          </View>
        )}
      </ScrollView>
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#f9fafb' },
  header: {
    backgroundColor: '#0C2D48',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 16,
  },
  backButton: { padding: 4 },
  headerTitle: { color: 'white', fontSize: 18, fontWeight: '700' },
  content: { padding: 16, gap: 16 },
  intro: { color: '#6b7280', fontSize: 14, lineHeight: 20 },
  banner: { flexDirection: 'row', alignItems: 'center', gap: 10, borderRadius: 10, padding: 12 },
  bannerReady: { backgroundColor: '#f0fdf4' },
  bannerMissing: { backgroundColor: '#fffbeb' },
  bannerText: { flex: 1, fontSize: 13, lineHeight: 18 },
  card: {
    backgroundColor: 'white',
    borderRadius: 12,
    padding: 16,
    borderWidth: 1,
    borderColor: '#e5e7eb',
    gap: 12,
  },
  cardHeader: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  cardHeaderText: { flex: 1 },
  cardTitle: { fontSize: 16, fontWeight: '600', color: '#111827' },
  cardHint: { fontSize: 12, color: '#6b7280', marginTop: 2 },
  docRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: '#f3f4f6',
    borderRadius: 8,
    padding: 10,
  },
  docRowText: { flex: 1, fontSize: 13, color: '#374151' },
  uploadButton: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    borderWidth: 1,
    borderColor: '#0C2D48',
    borderStyle: 'dashed',
    borderRadius: 8,
    paddingVertical: 12,
  },
  uploadButtonText: { color: '#0C2D48', fontWeight: '600', fontSize: 14 },
  loadingRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, paddingVertical: 12 },
  loadingText: { color: '#6b7280', fontSize: 13 },
});

export default CrossBorderDocumentsScreen;
