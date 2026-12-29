import React, { useState, useEffect, useCallback } from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  ScrollView,
  StyleSheet,
  StatusBar,
  ActivityIndicator,
  Modal,
  TextInput,
  Alert,
  RefreshControl
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import MaterialIcons from 'react-native-vector-icons/MaterialIcons';
import apiService from '../../services/apiService';

// Saved repeat routes. Templates are created from the booking form ("Save as
// template") and picked there too; this screen only lists, renames and
// deletes them. For corporate accounts the list is shared with the team, and
// the server says per template whether this user may change it (canEdit).

const formatLastUsed = (value) => {
  if (!value) return 'Never used';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? 'Never used' : `Last used ${date.toLocaleDateString()}`;
};

const BookingTemplatesScreen = ({ navigation }) => {
  const [templates, setTemplates] = useState([]);
  const [shared, setShared] = useState(false);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  const [renaming, setRenaming] = useState(null);
  const [newName, setNewName] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const loadTemplates = useCallback(async () => {
    try {
      setError('');
      const response = await apiService.getBookingTemplates();
      setTemplates(response.data || []);
      setShared(Boolean(response.meta?.shared));
    } catch (err) {
      setError(err.message || 'Unable to load your templates.');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    loadTemplates();
  }, [loadTemplates]);

  const onRefresh = () => {
    setRefreshing(true);
    loadTemplates();
  };

  const openRename = (template) => {
    setRenaming(template);
    setNewName(template.name || '');
  };

  const submitRename = async () => {
    const name = newName.trim();
    if (!name) {
      Alert.alert('Templates', 'A template name is required.');
      return;
    }
    setSubmitting(true);
    try {
      const response = await apiService.updateBookingTemplate(renaming._id, { name });
      setTemplates(prev => prev.map(item => (item._id === renaming._id ? { ...item, ...response.data } : item)));
      setRenaming(null);
    } catch (err) {
      Alert.alert('Templates', err.message || 'Unable to rename the template.');
    } finally {
      setSubmitting(false);
    }
  };

  const confirmDelete = (template) => {
    Alert.alert(
      'Delete template',
      shared
        ? `Delete "${template.name}" for everyone on your team?`
        : `Delete "${template.name}"?`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete',
          style: 'destructive',
          onPress: async () => {
            try {
              await apiService.deleteBookingTemplate(template._id);
              setTemplates(prev => prev.filter(item => item._id !== template._id));
            } catch (err) {
              Alert.alert('Templates', err.message || 'Unable to delete the template.');
            }
          }
        }
      ]
    );
  };

  return (
    <SafeAreaView edges={['top','left','right','bottom']} style={styles.container}>
      <StatusBar barStyle="light-content" backgroundColor="#0C2D48" />
      <View style={styles.header}>
        <TouchableOpacity onPress={() => navigation.goBack()} style={styles.backButton}>
          <MaterialIcons name="arrow-back" size={24} color="#fff" />
        </TouchableOpacity>
        <Text style={styles.headerTitle}>Booking Templates</Text>
      </View>

      {loading ? (
        <View style={styles.center}>
          <ActivityIndicator color="#0C2D48" />
          <Text style={styles.muted}>Loading templates...</Text>
        </View>
      ) : (
        <ScrollView
          contentContainerStyle={styles.content}
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} />}
        >
          {error ? <Text style={styles.error}>{error}</Text> : null}
          {shared ? (
            <Text style={styles.hint}>These templates are shared with your corporate team.</Text>
          ) : null}
          {templates.length === 0 && !error ? (
            <Text style={styles.muted}>
              No templates yet. Fill in a booking and tap "Save as template" to reuse the route next time.
            </Text>
          ) : null}

          {templates.map((template) => (
            <View key={template._id} style={styles.card}>
              <View style={styles.cardMain}>
                <Text style={styles.name}>{template.name}</Text>
                <Text style={styles.detail} numberOfLines={2}>
                  {template.pickup?.address} → {template.delivery?.address}
                </Text>
                {template.cargo?.type ? <Text style={styles.detail}>{template.cargo.type}</Text> : null}
                <Text style={styles.meta}>
                  {[
                    `Used ${template.usageCount || 0}×`,
                    formatLastUsed(template.lastUsedAt),
                    shared && template.owner?.fullName ? `by ${template.owner.fullName}` : null
                  ].filter(Boolean).join(' • ')}
                </Text>
              </View>
              {template.canEdit ? (
                <View style={styles.cardActions}>
                  <TouchableOpacity style={styles.actionBtn} onPress={() => openRename(template)}>
                    <MaterialIcons name="edit" size={20} color="#0C2D48" />
                    <Text style={styles.actionText}>Rename</Text>
                  </TouchableOpacity>
                  <TouchableOpacity style={styles.actionBtn} onPress={() => confirmDelete(template)}>
                    <MaterialIcons name="delete-outline" size={20} color="#dc2626" />
                    <Text style={[styles.actionText, { color: '#dc2626' }]}>Delete</Text>
                  </TouchableOpacity>
                </View>
              ) : null}
            </View>
          ))}
        </ScrollView>
      )}

      <Modal visible={Boolean(renaming)} transparent animationType="slide" onRequestClose={() => setRenaming(null)}>
        <View style={styles.overlay}>
          <View style={styles.sheet}>
            <Text style={styles.sheetTitle}>Rename Template</Text>
            <TextInput
              style={styles.input}
              placeholder="Template name"
              value={newName}
              onChangeText={setNewName}
              maxLength={80}
              autoFocus
            />
            <View style={styles.sheetActions}>
              <TouchableOpacity style={[styles.sheetBtn, styles.cancelBtn]} onPress={() => setRenaming(null)}>
                <Text style={styles.cancelText}>Cancel</Text>
              </TouchableOpacity>
              <TouchableOpacity style={[styles.sheetBtn, styles.saveBtn]} onPress={submitRename} disabled={submitting}>
                {submitting ? <ActivityIndicator color="#fff" /> : <Text style={styles.saveText}>Save</Text>}
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#f9fafb' },
  header: { flexDirection: 'row', alignItems: 'center', backgroundColor: '#0C2D48', paddingHorizontal: 16, paddingVertical: 14 },
  backButton: { padding: 4 },
  headerTitle: { flex: 1, color: '#fff', fontSize: 18, fontWeight: '800', marginLeft: 8 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 8 },
  content: { padding: 16, gap: 12 },
  muted: { color: '#6b7280', textAlign: 'center', marginTop: 12 },
  hint: { color: '#1e40af', fontSize: 12 },
  error: { color: '#dc2626', marginBottom: 8 },
  card: { backgroundColor: '#fff', borderRadius: 14, padding: 14, flexDirection: 'row', justifyContent: 'space-between', borderWidth: 1, borderColor: '#eef2f7' },
  cardMain: { flex: 1, paddingRight: 8 },
  name: { fontSize: 15, fontWeight: '800', color: '#0f172a' },
  detail: { fontSize: 12, color: '#6b7280', marginTop: 2 },
  meta: { fontSize: 11, color: '#9ca3af', marginTop: 6 },
  cardActions: { justifyContent: 'center', gap: 12 },
  actionBtn: { alignItems: 'center' },
  actionText: { fontSize: 11, color: '#0C2D48', fontWeight: '700', marginTop: 2 },
  overlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.5)', justifyContent: 'flex-end' },
  sheet: { backgroundColor: '#fff', borderTopLeftRadius: 20, borderTopRightRadius: 20, padding: 20 },
  sheetTitle: { fontSize: 18, fontWeight: '800', color: '#0f172a', marginBottom: 12 },
  input: { minHeight: 46, borderRadius: 12, borderWidth: 1, borderColor: '#cbd5e1', paddingHorizontal: 12, marginBottom: 10, color: '#0f172a' },
  sheetActions: { flexDirection: 'row', gap: 10, marginTop: 6 },
  sheetBtn: { flex: 1, minHeight: 46, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
  cancelBtn: { backgroundColor: '#f1f5f9' },
  cancelText: { color: '#334155', fontWeight: '700' },
  saveBtn: { backgroundColor: '#0C2D48' },
  saveText: { color: '#fff', fontWeight: '800' }
});

export default BookingTemplatesScreen;
