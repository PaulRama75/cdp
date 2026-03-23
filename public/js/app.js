// Status select color update
document.querySelectorAll('.status-select').forEach(select => {
  select.addEventListener('change', function() {
    this.className = 'status-select status-' + this.value;
  });
});

// Toggle edit row in user management
function toggleEdit(userId) {
  const row = document.getElementById('edit-' + userId);
  if (row) {
    row.style.display = row.style.display === 'none' ? '' : 'none';
  }
}

// Close dropdowns when clicking outside
document.addEventListener('click', function(e) {
  if (!e.target.closest('.dropdown')) {
    document.querySelectorAll('.dropdown-menu.show').forEach(m => m.classList.remove('show'));
  }
});

// Auto-dismiss alerts after 5 seconds
document.querySelectorAll('.alert').forEach(alert => {
  setTimeout(() => {
    alert.style.opacity = '0';
    alert.style.transition = 'opacity 0.3s';
    setTimeout(() => alert.remove(), 300);
  }, 5000);
});
