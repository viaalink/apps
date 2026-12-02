# A certificate authority of your own (POSTAL_EXTRA_CA_FILE in .env), trusted besides the
# public ones: needed when Authentik's https certificate is not a public one.
# Postal's Ruby may bind low ports, and a program with such a right ignores SSL_CERT_FILE,
# so the file is added here. Without the setting the file is empty and nothing changes.
extra_ca = "/etc/ssl/via-extra-ca.pem"
if File.size?(extra_ca)
  OpenSSL::SSL::SSLContext::DEFAULT_CERT_STORE.add_file(extra_ca)
  # Libraries that make a certificate store of their own start from the default paths.
  OpenSSL::X509::Store.prepend(Module.new do
    define_method(:set_default_paths) do
      super()
      add_file(extra_ca)
      self
    end
  end)
end
